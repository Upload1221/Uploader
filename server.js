import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import AdmZip from 'adm-zip';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fastify = Fastify({ logger: true, trustProxy: true, maxParamLength: 1000 });

const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO, ADMIN_PASSWORD } = process.env;
const TARGET_DIR = 'files';
const PASS_FILE = 'pass.json';
const COUNT_FILE = 'downloads.json';
const COMMENT_FILE = 'comments.json';
const RESERVED = [PASS_FILE, COUNT_FILE, COMMENT_FILE];
const isReserved = name => name.startsWith('.') || RESERVED.includes(name.toLowerCase());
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
  } catch (err) {
    if (err.message.includes('(404)')) return { map: {}, sha: undefined };
    throw err;
  }
}

// downloads.json / comments.json（メモリに持ち、変更があればGitHubへ保存）
const store = { [COUNT_FILE]: null, [COMMENT_FILE]: null };
const dirty = new Set();

async function loadJson(name) {
  if (store[name]) return store[name];
  let data = {};
  try {
    const meta = await githubApi(`/contents/${TARGET_DIR}/${name}`);
    const blob = await githubApi(`/git/blobs/${meta.sha}`);
    data = JSON.parse(Buffer.from(blob.content, 'base64').toString('utf8'));
  } catch (err) {
    if (!err.message.includes('(404)')) throw err; // 読めないときは上書きしない
  }
  store[name] ||= data;
  return store[name];
}

// GitHubへの書き込みは1つずつ順番に行う
let queue = Promise.resolve();
function withLock(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

function flush() {
  return withLock(async () => {
    for (const name of [...dirty]) {
      dirty.delete(name);
      try {
        const apiPath = `/contents/${TARGET_DIR}/${name}`;
        let sha;
        try { sha = (await githubApi(apiPath)).sha; }
        catch (err) { if (!err.message.includes('(404)')) throw err; }
        await githubApi(apiPath, {
          method: 'PUT',
          body: JSON.stringify({
            message: `Update ${name} [skip render]`,
            content: Buffer.from(JSON.stringify(store[name], null, 2)).toString('base64'),
            ...(sha ? { sha } : {})
          })
        });
      } catch (err) {
        dirty.add(name);
        fastify.log.error(err);
      }
    }
  });
}
setInterval(flush, 60 * 1000);
process.once('SIGTERM', () => flush().finally(() => process.exit(0)));

// 1. ファイル一覧取得（pass.json自体は一覧から除外し、パス有無フラグだけを付与）
fastify.get('/api/files', async (req, reply) => {
  try {
    const [items, { map: passMap }, counts, comments] = await Promise.all([
      githubApi(`/contents/${TARGET_DIR}`),
      getPassMap(),
      loadJson(COUNT_FILE),
      loadJson(COMMENT_FILE)
    ]);
    if (!Array.isArray(items)) return { files: [] };

    const files = items
      .filter(item => item.type === 'file' && !isReserved(item.name))
      .map(item => ({
        name: item.name,
        size: item.size,
        hasPassword: Boolean(passMap[item.name]),
        downloads: counts[item.name] || 0,
        comments: (comments[item.name] || []).length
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

  if (isReserved(fileName)) return reply.code(404).send({ error: 'Not found' });

  // 送信に成功したときだけDL回数を増やす
  const sendFile = async buf => {
    try {
      const counts = await loadJson(COUNT_FILE);
      counts[fileName] = (counts[fileName] || 0) + 1;
      dirty.add(COUNT_FILE);
    } catch (err) { req.log.error(err); }
    return reply.type('application/octet-stream').send(buf);
  };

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
    return sendFile(buffer);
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
      return sendFile(Buffer.from(arrayBuffer));
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: 'Download failed' });
    }
  }
});
// 管理者認証
const verifyAdmin = (req, reply) => {
  if (!ADMIN_PASSWORD || req.headers['x-admin-password'] !== ADMIN_PASSWORD) {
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

    if (isReserved(finalFileName)) {
      return reply.code(400).send({ error: 'そのファイル名は使えません' });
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
    if (isReserved(fileName)) return reply.code(400).send({ error: '削除できないファイルです' });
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

    for (const name of [COUNT_FILE, COMMENT_FILE]) {
      const data = await loadJson(name);
      if (fileName in data) { delete data[fileName]; dirty.add(name); }
    }
    await flush();

    try { await fs.unlink(path.join(LOCAL_FILES_DIR, fileName)); } catch {}
    return { ok: true };
  } catch (err) {
    req.log.error(err);
    return reply.code(500).send({ error: err.message });
  }
});

// 5. 管理者：ファイル名の変更（1回のコミットで移動。大きいファイルもOK）
fastify.post('/api/admin/rename', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;
  const from = path.basename(String(req.body?.from || ''));
  const to = path.basename(String(req.body?.to || '').trim()).replace(/[\\/:*?"<>|]/g, '_');
  if (!from || !to || isReserved(from) || isReserved(to)) {
    return reply.code(400).send({ error: 'そのファイル名は使えません' });
  }
  if (from === to) return { ok: true };

  try {
    const error = await withLock(async () => {
      const items = await githubApi(`/contents/${TARGET_DIR}`);
      const source = items.find(i => i.name === from);
      if (!source) return '元のファイルがありません';
      if (items.some(i => i.name === to)) return '同じ名前のファイルがあります';

      const { default_branch: branch } = await githubApi('');
      const head = (await githubApi(`/git/ref/heads/${branch}`)).object.sha;
      const baseTree = (await githubApi(`/git/commits/${head}`)).tree.sha;
      const entry = { mode: '100644', type: 'blob' };
      const tree = [
        { ...entry, path: `${TARGET_DIR}/${to}`, sha: source.sha },
        { ...entry, path: `${TARGET_DIR}/${from}`, sha: null }
      ];
      const { map } = await getPassMap();
      if (map[from]) {
        map[to] = map[from];
        delete map[from];
        tree.push({ ...entry, path: `${TARGET_DIR}/${PASS_FILE}`, content: JSON.stringify(map, null, 2) });
      }
      const post = (url, body, method = 'POST') => githubApi(url, { method, body: JSON.stringify(body) });
      const newTree = await post('/git/trees', { base_tree: baseTree, tree });
      const commit = await post('/git/commits', {
        message: `Rename ${from} to ${to} [skip render]`, tree: newTree.sha, parents: [head]
      });
      await post(`/git/refs/heads/${branch}`, { sha: commit.sha }, 'PATCH');
    });
    if (error) return reply.code(400).send({ error });

    for (const name of [COUNT_FILE, COMMENT_FILE]) {
      const data = await loadJson(name);
      if (from in data) { data[to] = data[from]; delete data[from]; dirty.add(name); }
    }
    await flush();
    try { await fs.rename(path.join(LOCAL_FILES_DIR, from), path.join(LOCAL_FILES_DIR, to)); } catch {}
    return { ok: true };
  } catch (err) {
    req.log.error(err);
    return reply.code(500).send({ error: '名前の変更に失敗しました' });
  }
});

// 6. コメント（誰でも投稿可・削除は管理者のみ）
fastify.get('/api/comments/:fileName', async req => {
  const all = await loadJson(COMMENT_FILE);
  const name = req.params.fileName;
  return { comments: Object.hasOwn(all, name) ? all[name] : [] };
});

const lastPost = new Map();
fastify.post('/api/comments/:fileName', async (req, reply) => {
  const fileName = path.basename(req.params.fileName);
  const name = String(req.body?.name || '').trim().slice(0, 30) || '名無し';
  const text = String(req.body?.text || '').trim().slice(0, 500);
  if (!text) return reply.code(400).send({ error: 'コメントを入力してください' });
  if (Date.now() - (lastPost.get(req.ip) || 0) < 15000) {
    return reply.code(429).send({ error: '少し待ってから投稿してください' });
  }
  const items = await githubApi(`/contents/${TARGET_DIR}`);
  if (isReserved(fileName) || !items.some(i => i.name === fileName)) {
    return reply.code(404).send({ error: 'ファイルがありません' });
  }
  const all = await loadJson(COMMENT_FILE);
  (all[fileName] ||= []).push({ id: Date.now().toString(36), name, text, date: new Date().toISOString() });
  lastPost.set(req.ip, Date.now());
  dirty.add(COMMENT_FILE);
  await flush();
  return { ok: true };
});

fastify.delete('/api/admin/comments/:fileName/:id', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;
  const all = await loadJson(COMMENT_FILE);
  const name = req.params.fileName;
  if (Object.hasOwn(all, name)) {
    all[name] = all[name].filter(c => c.id !== req.params.id);
    dirty.add(COMMENT_FILE);
    await flush();
  }
  return { ok: true };
});

const port = process.env.PORT || 3000;
fastify.listen({ port, host: '0.0.0.0' }, (err) => {
  if (err) {
    fastify.log.error(err);
    process.exit(1);
  }
});
