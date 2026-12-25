import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fastify = Fastify({ logger: true });

const FILES_DIR = path.join(__dirname, 'files');

// 1. 静的HTML配信（publicフォルダ）
fastify.register(fastifyStatic, {
  root: path.join(__dirname, 'public'),
});

// 2. ダウンロード用ファイル配信（filesフォルダ）
fastify.register(fastifyStatic, {
  root: FILES_DIR,
  prefix: '/download/',
  decorateReply: false,
  setHeaders: (res, filePath) => {
    // ブラウザで開かず必ずダウンロードダイアログを出す設定
    const fileName = encodeURIComponent(path.basename(filePath));
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${fileName}`);
  }
});

// 【GAS用】超軽量ヘルスチェック
fastify.get('/ping', async () => 'ok');

// 3. filesフォルダの中身を自動取得して一覧を返すAPI
fastify.get('/api/files', async (req, reply) => {
  try {
    await fs.mkdir(FILES_DIR, { recursive: true });
    const entries = await fs.readdir(FILES_DIR, { withFileTypes: true });

    const files = [];
    for (const entry of entries) {
      // フォルダや隠しファイル（.gitkeepなど）は除外
      if (!entry.isFile() || entry.name.startsWith('.')) continue;

      const fullPath = path.join(FILES_DIR, entry.name);
      const stat = await fs.stat(fullPath);

      files.push({
        name: entry.name,
        size: stat.size,
        updatedAt: stat.mtime,
      });
    }

    // 更新日時が新しい順に並び替え
    files.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    return { files };
  } catch (err) {
    req.log.error(err);
    return reply.code(500).send({ error: 'ファイル一覧の取得に失敗しました' });
  }
});

const port = process.env.PORT || 3000;
fastify.listen({ port, host: '0.0.0.0' }, (err) => {
  if (err) {
    fastify.log.error(err);
    process.exit(1);
  }
});
