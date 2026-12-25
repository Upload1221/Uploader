import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fastify = Fastify({ logger: true });

const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO, ADMIN_PASSWORD } = process.env;
const TARGET_DIR = 'files'; // リポジトリ内の保存先フォルダ
const LOCAL_FILES_DIR = path.join(__dirname, TARGET_DIR);

// 最大100MBまで受信許可（GitHub APIの上限に合わせる）
fastify.register(fastifyMultipart, {
  limits: { fileSize: 100 * 1024 * 1024 }
});

// 静的HTML配信
fastify.register(fastifyStatic, {
  root: path.join(__dirname, 'public'),
});

// 【GAS用】超軽量ヘルスチェック
fastify.get('/ping', async () => 'ok');

// GitHub API 共通ヘルパー
async function githubApi(endpoint, options = {}) {
  const url = `https://github.com{GITHUB_OWNER}/${GITHUB_REPO}${endpoint}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      'Authorization': `Bearer ${GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub API Error (${res.status}): ${errText}`);
  }
  return res.status === 204 ? null : res.json();
}

// 1. ファイル一覧取得（GitHubリポジトリの files/ フォルダから最新情報を直接取得）
fastify.get('/api/files', async (req, reply) => {
  try {
    const items = await githubApi(`/contents/${TARGET_DIR}`);
    if (!Array.isArray(items)) return { files: [] };

    const files = items
      .filter(item => item.type === 'file' && !item.name.startsWith('.'))
      .map(item => ({
        name: item.name,
        size: item.size,
        sha: item.sha
      }));

    return { files };
  } catch (err) {
    // まだ files フォルダが無い場合は空配列を返す
    if (err.message.includes('404')) return { files: [] };
    req.log.error(err);
    return reply.code(500).send({ error: '一覧の取得に失敗しました' });
  }
});

// 2. ダウンロード（ローカルにあれば即配信、再デプロイ前ならGitHubから直接取得して配信）
fastify.get('/download/:fileName', async (req, reply) => {
  const fileName = path.basename(req.params.fileName);
  const encodedName = encodeURIComponent(fileName);
  reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodedName}`);

  // まずサーバー内のキャッシュ/ローカルファイルを確認
  try {
    const localPath = path.join(LOCAL_FILES_DIR, fileName);
    const buffer = await fs.readFile(localPath);
    return reply.type('application/octet-stream').send(buffer);
  } catch {
    // ローカルに無ければGitHub API経由でバイナリを取得して流す
    try {
      const res = await fetch(
        `https://github.com{GITHUB_OWNER}/${GITHUB_REPO}/contents/${TARGET_DIR}/${encodedName}`,
        {
          headers: {
            'Authorization': `Bearer ${GITHUB_TOKEN}`,
            'Accept': 'application/vnd.github.raw+json',
            'X-GitHub-Api-Version': '2022-11-28'
          }
        }
      );
      if (!res.ok) return reply.code(404).send({ error: 'ファイルが見つかりません' });
      const arrayBuffer = await res.arrayBuffer();
      return reply.type('application/octet-stream').send(Buffer.from(arrayBuffer));
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: 'ダウンロードに失敗しました' });
    }
  }
});

// --- ここから管理者専用API ---
const verifyAdmin = (req, reply) => {
  if (req.headers['x-admin-password'] !== ADMIN_PASSWORD) {
    reply.code(401).send({ error: '管理者パスワードが違います' });
    return false;
  }
  return true;
};

// 3. 管理者：Webからアップロード → GitHubリポジトリに自動コミット
fastify.post('/api/admin/upload', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;

  try {
    const data = await req.file();
    if (!data) return reply.code(400).send({ error: 'ファイルがありません' });

    const fileName = path.basename(data.filename);
    const buffer = await data.toBuffer();
    const contentBase64 = buffer.toString('base64');
    const apiPath = `/contents/${TARGET_DIR}/${encodeURIComponent(fileName)}`;

    // 同名ファイルが既にある場合は上書き用に sha を取得
    let existingSha = undefined;
    try {
      const existing = await githubApi(apiPath);
      existingSha = existing.sha;
    } catch {
      // 新規ファイルの場合は何もしない
    }

    // GitHubリポジトリへコミット
    await githubApi(apiPath, {
      method: 'PUT',
      body: JSON.stringify({
        message: `Upload ${fileName} via Web UI`,
        content: contentBase64,
        ...(existingSha ? { sha: existingSha } : {})
      })
    });

    // 再デプロイ完了前でもすぐDLできるようローカルにも一時保存
    await fs.mkdir(LOCAL_FILES_DIR, { recursive: true });
    await fs.writeFile(path.join(LOCAL_FILES_DIR, fileName), buffer);

    return { ok: true };
  } catch (err) {
    req.log.error(err);
    return reply.code(500).send({ error: err.message });
  }
});

// 4. 管理者：GitHubリポジトリからファイル削除
fastify.delete('/api/admin/files/:fileName', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;

  try {
    const fileName = path.basename(req.params.fileName);
    const apiPath = `/contents/${TARGET_DIR}/${encodeURIComponent(fileName)}`;
    const existing = await githubApi(apiPath);

    await githubApi(apiPath, {
      method: 'DELETE',
      body: JSON.stringify({
        message: `Delete ${fileName} via Web UI`,
        sha: existing.sha
      })
    });

    // ローカルからも削除
    try { await fs.unlink(path.join(LOCAL_FILES_DIR, fileName)); } catch {}
    return { ok: true };
  } catch (err) {
    req.log.error(err);
    return reply.code(500).send({ error: err.message });
  }
});

const port = process.env.PORT || 3000;
fastify.listen({ port, host: '0.0.0.0' }, (err) => {
  if (err) {
    fastify.log.error(err);
    process.exit(1);
  }
});
