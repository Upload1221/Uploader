import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fastify = Fastify({ logger: true });

// 環境変数から設定を読み込み
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const BUCKET_NAME = 'uploads';

// 静的ファイル（HTML）配信
fastify.register(fastifyStatic, {
  root: path.join(__dirname, 'public'),
});

// 【GAS用】超軽量ヘルスチェック（DBアクセスなし・ラグゼロ）
fastify.get('/ping', async () => 'ok');

// 1. 訪問者：アクセス申請送信
fastify.post('/api/request', async (req, reply) => {
  const { name } = req.body || {};
  if (!name) return reply.code(400).send({ error: '名前を入力してください' });

  const token = crypto.randomBytes(16).toString('hex');
  const { error } = await supabase
    .from('access_requests')
    .insert({ applicant_name: name, token });

  if (error) {
    req.log.error(error);
    return reply.code(500).send({ error: error.message });
  }
  return { token, status: 'pending' };
});

// 2. 訪問者：ステータス確認 ＆ 承認済みならファイル一覧取得
fastify.get('/api/status', async (req, reply) => {
  const token = req.headers['x-access-token'];
  if (!token) return reply.code(401).send({ error: 'トークンがありません' });

  const { data: user, error: userError } = await supabase
    .from('access_requests')
    .select('status, applicant_name')
    .eq('token', token)
    .single();

  if (userError || !user) return reply.code(404).send({ error: '申請が見つかりません' });
  if (user.status !== 'approved') return { status: user.status };

  const { data: files, error: filesError } = await supabase
    .from('files')
    .select('id, display_name, file_size, created_at')
    .order('created_at', { ascending: false });

  if (filesError) {
    req.log.error(filesError);
    return reply.code(500).send({ error: filesError.message });
  }

  return { status: 'approved', name: user.applicant_name, files };
});

// 3. 承認済みユーザー：爆速ダウンロード用「署名付きURL」発行（有効期限60秒）
fastify.get('/api/download/:fileId', async (req, reply) => {
  const token = req.headers['x-access-token'];
  const { data: user } = await supabase
    .from('access_requests')
    .select('status')
    .eq('token', token)
    .single();

  if (!user || user.status !== 'approved') {
    return reply.code(403).send({ error: '権限がありません' });
  }

  const { data: file } = await supabase
    .from('files')
    .select('storage_path, display_name')
    .eq('id', req.params.fileId)
    .single();

  if (!file) return reply.code(404).send({ error: 'ファイルが存在しません' });

  const { data, error } = await supabase.storage
    .from(BUCKET_NAME)
    .createSignedUrl(file.storage_path, 60, { download: file.display_name });

  if (error) {
    req.log.error(error);
    return reply.code(500).send({ error: error.message });
  }
  return { downloadUrl: data.signedUrl };
});

// --- ここから管理者専用API ---
const verifyAdmin = (req, reply) => {
  if (req.headers['x-admin-password'] !== ADMIN_PASSWORD) {
    reply.code(401).send({ error: '管理者パスワードが違います' });
    return false;
  }
  return true;
};

// 4. 管理者：申請リスト取得
fastify.get('/api/admin/requests', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;
  const { data, error } = await supabase
    .from('access_requests')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) {
    req.log.error(error);
    return reply.code(500).send({ error: error.message });
  }
  return { requests: data };
});

// 5. 管理者：申請の承認
fastify.post('/api/admin/approve/:id', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;
  const { error } = await supabase
    .from('access_requests')
    .update({ status: 'approved' })
    .eq('id', req.params.id);

  if (error) {
    req.log.error(error);
    return reply.code(500).send({ error: error.message });
  }
  return { ok: true };
});

// 6. 管理者：直接アップロード用の「署名付きアップロードURL」発行
fastify.post('/api/admin/upload-url', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;
  const { fileName } = req.body;
  const storagePath = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  const { data, error } = await supabase.storage
    .from(BUCKET_NAME)
    .createSignedUploadUrl(storagePath);

  if (error) {
    req.log.error(error);
    return reply.code(500).send({ error: error.message });
  }
  return { signedUrl: data.signedUrl, storagePath, fileName };
});

// 7. 管理者：アップロード完了後のDB登録
fastify.post('/api/admin/files', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;
  const { displayName, storagePath, fileSize } = req.body;
  const { error } = await supabase
    .from('files')
    .insert({ display_name: displayName, storage_path: storagePath, file_size: fileSize });

  if (error) {
    req.log.error(error);
    return reply.code(500).send({ error: error.message });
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
