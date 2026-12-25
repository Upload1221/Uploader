import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import AdmZip from 'adm-zip';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fastify = Fastify({ logger: true });

const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO, ADMIN_PASSWORD } = process.env;
const TARGET_DIR = 'files';
const PASS_FILE = 'pass.json';
const LOCAL_FILES_DIR = path.join(__dirname, TARGET_DIR);

// 安全なAPIホスト組み立て
const API_HOST = 'https://' + ['api', 'github', 'com'].join('.');
const REPO_API_BASE = `${API_HOST}/repos/${GITHUB_OWNER}/${GITHUB_REPO}`;

fastify.register(fastifyMultipart, {
  limits: { fileSize: 100 * 1024 * 1024 }
});

fastify.register(fastifyStatic, {
  root: path.join(__dirname, 'public'),
});

fastify.get('/ping', async () => 'ok');

async function githubApi(endpoint, options = {}) {
  const url = `${REPO_API_BASE}${endpoint}`;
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
    throw new Error(`API Error (${res.status}): ${errText}`);
  }
  return res.status === 204 ? null : res.json();
}

// pass.json をGitHubから取得するヘルパー
async function getPassMap() {
  try {
    const data = await githubApi(`/contents/${TARGET_DIR}/${PASS_FILE}`);
    const jsonStr = Buffer.from(data.content, 'base64').toString('utf8');
    return { map: JSON.parse(jsonStr), sha: data.sha };
  } catch {
    return { map: {}, sha: undefined };
  }
}

// 1. ファイル一覧取得（pass.json自体は一覧から除外し、パス有無フラグだけを付与）
fastify.get('/api/files', async (req, reply) => {
  try {
    const [items, { map: passMap }] = await Promise.all([
      githubApi(`/contents/${TARGET_DIR}`),
      getPassMap()
    ]);
    if (!Array.isArray(items)) return { files: [] };

    const files = items
      .filter(item => item.type === 'file' && !item.name.startsWith('.') && item.name !== PASS_FILE)
      .map(item => ({
        name: item.name,
        size: item.size,
        hasPassword: Boolean(passMap[item.name])
      }));

    return { files };
  } catch (err) {
    if (err.message.includes('404')) return { files: [] };
    req.log.error(err);
    return reply.code(500).send({ error: '一覧の取得に失敗しました' });
  }
});
// 2. ダウンロード配信（pass.json 照合付き）
fastify.get('/download/:fileName', async (req, reply) => {
  const fileName = path.basename(req.params.fileName);
  const inputPass = String(req.query.pass || '');

  // パスワード確認
  const { map: passMap } = await getPassMap();
  const requiredPass = passMap[fileName];
  if (requiredPass && requiredPass !== inputPass) {
    return reply.code(403).send({ error: 'ダウンロードパスワードが違います' });
  }

  const encodedName = encodeURIComponent(fileName);
  reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodedName}`);

  try {
    const localPath = path.join(LOCAL_FILES_DIR, fileName);
    const buffer = await fs.readFile(localPath);
    return reply.type('application/octet-stream').send(buffer);
  } catch {
    try {
      const res = await fetch(
        `${REPO_API_BASE}/contents/${TARGET_DIR}/${encodedName}`,
        {
          headers: {
            'Authorization': `Bearer ${GITHUB_TOKEN}`,
            'Accept': 'application/vnd.github.raw+json',
            'X-GitHub-Api-Version': '2022-11-28'
          }
        }
      );
      if (!res.ok) return reply.code(404).send({ error: 'Not found' });
      const arrayBuffer = await res.arrayBuffer();
      return reply.type('application/octet-stream').send(Buffer.from(arrayBuffer));
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: 'Download failed' });
    }
  }
});
// 管理者認証
const verifyAdmin = (req, reply) => {
  if (req.headers['x-admin-password'] !== ADMIN_PASSWORD) {
    reply.code(401).send({ error: 'Invalid password' });
    return false;
  }
  return true;
};

// pass.json を保存・更新するヘルパー
async function savePassMap(map, sha) {
  const contentBase64 = Buffer.from(JSON.stringify(map, null, 2), 'utf8').toString('base64');
  await githubApi(`/contents/${TARGET_DIR}/${PASS_FILE}`, {
    method: 'PUT',
    body: JSON.stringify({
      message: 'Update pass.json',
      content: contentBase64,
      ...(sha ? { sha } : {})
    })
  });
}

// 3. 管理者：複数ファイル受信 → ZIP化 → pass.json 更新 → 保存
fastify.post('/api/admin/upload', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;

  try {
    let folderName = '';
    let dlPassword = '';
    const uploadedFiles = [];

    for await (const part of req.parts()) {
      if (part.type === 'field' && part.fieldname === 'folderName') {
        folderName = String(part.value || '').trim();
      } else if (part.type === 'field' && part.fieldname === 'dlPassword') {
        dlPassword = String(part.value || '').trim();
      } else if (part.type === 'file') {
        const safeName = path.basename(part.filename);
        if (safeName === '.DS_Store' || safeName.startsWith('._')) continue;
        const buf = await part.toBuffer();
        uploadedFiles.push({ name: safeName, buffer: buf });
      }
    }

    if (uploadedFiles.length === 0) {
      return reply.code(400).send({ error: 'ファイルを選択してください' });
    }

    let finalFileName = '';
    let finalBuffer = null;

    if (folderName) {
      const cleanFolder = folderName.replace(/[\\/:*?"<>|]/g, '_');
      const zip = new AdmZip();
      for (const f of uploadedFiles) {
        zip.addFile(`${cleanFolder}/${f.name}`, f.buffer);
      }
      finalBuffer = zip.toBuffer();
      finalFileName = `${cleanFolder}.zip`;
    } else {
      finalBuffer = uploadedFiles[0].buffer;
      finalFileName = uploadedFiles[0].name;
    }

    const contentBase64 = finalBuffer.toString('base64');
    const apiPath = `/contents/${TARGET_DIR}/${encodeURIComponent(finalFileName)}`;

    let existingSha = undefined;
    try {
      const existing = await githubApi(apiPath);
      existingSha = existing.sha;
    } catch {}

    await githubApi(apiPath, {
      method: 'PUT',
      body: JSON.stringify({
        message: `Upload ${finalFileName}`,
        content: contentBase64,
        ...(existingSha ? { sha: existingSha } : {})
      })
    });

    // pass.json の更新（パス指定があれば追加、空欄なら既存エントリを削除）
    const { map: passMap, sha: passSha } = await getPassMap();
    if (dlPassword) {
      passMap[finalFileName] = dlPassword;
      await savePassMap(passMap, passSha);
    } else if (passMap[finalFileName]) {
      delete passMap[finalFileName];
      await savePassMap(passMap, passSha);
    }

    await fs.mkdir(LOCAL_FILES_DIR, { recursive: true });
    await fs.writeFile(path.join(LOCAL_FILES_DIR, finalFileName), finalBuffer);

    return { ok: true, fileName: finalFileName };
  } catch (err) {
    req.log.error(err);
    return reply.code(500).send({ error: err.message });
  }
});
// 4. 管理者：ファイル削除（pass.json からも自動削除）
fastify.delete('/api/admin/files/:fileName', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;

  try {
    const fileName = path.basename(req.params.fileName);
    const apiPath = `/contents/${TARGET_DIR}/${encodeURIComponent(fileName)}`;
    const existing = await githubApi(apiPath);

    await githubApi(apiPath, {
      method: 'DELETE',
      body: JSON.stringify({
        message: `Delete ${fileName}`,
        sha: existing.sha
      })
    });

    // pass.json に記録があれば一緒に消す
    const { map: passMap, sha: passSha } = await getPassMap();
    if (passMap[fileName]) {
      delete passMap[fileName];
      await savePassMap(passMap, passSha);
    }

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
