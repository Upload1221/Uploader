import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fastify = Fastify({ logger: true });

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

// 【GAS用】超軽量ヘルスチェック
fastify.get('/ping', async () => 'ok');

// 1. 誰でも閲覧可能：ファイル一覧取得
fastify.get('/api/files', async (req, reply) => {
  const { data: files, error } = await supabase
    .from('files')
    .select('id, display_name, file_size, created_at')
    .order('created_at', { ascending: false });

  if (error) {
    req.log.error(error);
    return reply.code(500).send({ error: error.message });
  }
  return { files };
});

// 2. 誰でも利用可能：爆速ダウンロード用「署名付きURL」発行（有効期限60秒）
fastify.get('/api/download/:fileId', async (req, reply) => {
  const { data: file, error: fileError } = await supabase
    .from('files')
    .select('storage_path, display_name')
    .eq('id', req.params.fileId)
    .single();

  if (fileError || !file) return reply.code(404).send({ error: 'ファイルが存在しません' });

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

// 3. 管理者：直接アップロード用の「署名付きアップロードURL」発行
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

// 4. 管理者：アップロード完了後のDB登録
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

// 5. 管理者：ファイル削除（StorageとDBの両方から削除）
fastify.delete('/api/admin/files/:id', async (req, reply) => {
  if (!verifyAdmin(req, reply)) return;

  const { data: file } = await supabase
    .from('files')
    .select('storage_path')
    .eq('id', req.params.id)
    .single();

  if (file) {
    await supabase.storage.from(BUCKET_NAME).remove([file.storage_path]);
    await supabase.from('files').delete().eq('id', req.params.id);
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
