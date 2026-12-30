/**
 * API do Baú.
 *
 * Autenticação: cabeçalho X-Api-Key com o token do usuário (bau_…) para os arquivos, ou com a
 * ADMIN_KEY para administrar usuários e cotas.
 * Endereços assinados, sem login: /s/ (link compartilhado), /d/ e /v/ (baixar e ver, do dono)
 * e /t/ (miniatura). Valem até o prazo que levam na própria URL.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { HttpError, SECURITY_HEADERS, createHttpServer, createRouter, intParam, readJson, sendJson } from './http.js';
import { openApiSpec } from './openapi.js';
import { KINDS } from './shared/filetype.js';

const digest = (s) => createHash('sha256').update(String(s)).digest();

/** Cabeçalho Content-Disposition com nome em UTF-8 e alternativa ASCII para navegadores antigos. */
export function contentDisposition(name, inline) {
  const ascii = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** "bytes=0-99" → { start, end } dentro do tamanho; null se inválido ou várias faixas. */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start <= end && start < size ? { start, end } : 'unsatisfiable';
}

const PAGE = (title, text) => `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f2f0ea;color:#121a33;font:17px/1.5 system-ui,sans-serif}main{max-width:420px;padding:32px;text-align:center}h1{font-size:24px;margin:0 0 8px}p{margin:0;color:#4a5270}</style><main><h1>${title}</h1><p>${text}</p></main></html>`;

/**
 * @param {{ storage: Awaited<ReturnType<import('./storage.js').createStorage>>, adminKey?: string, staticDir?: string|null,
 *   corsOrigins?: string[], rateLimit?: object, trustProxy?: boolean, now?: () => Date, thumbnails?: boolean }} options
 */
export function createUploadServer({ storage, adminKey = '', staticDir = null, corsOrigins = [], rateLimit, trustProxy = false, now = () => new Date(), thumbnails = true }) {
  const expected = adminKey ? digest(adminKey) : null;
  const keyOf = (req) => req.headers['x-api-key'] ?? /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? null;
  const isAdminKey = (k) => Boolean(expected && k && timingSafeEqual(digest(k), expected));
  const user = (handler) => async (ctx) => {
    const k = keyOf(ctx.req);
    if (!k) throw new HttpError(401, 'missing_key', 'Envie o seu token no cabeçalho X-Api-Key.');
    const u = storage.authenticate(String(k));
    if (!u) throw new HttpError(401, 'invalid_key', isAdminKey(String(k)) ? 'Esta é a chave de administrador: os arquivos ficam com os usuários. Use o token de um usuário.' : 'Token inválido.');
    return handler({ ...ctx, user: u });
  };
  const admin = (handler) => async (ctx) => {
    if (expected) {
      const k = keyOf(ctx.req);
      if (!k) throw new HttpError(401, 'missing_key', 'A administração exige a chave (cabeçalho X-Api-Key).');
      if (!isAdminKey(String(k))) throw new HttpError(401, 'invalid_key', 'Chave inválida.');
    }
    return handler(ctx);
  };
  const noContent = (res) => res.writeHead(204, { ...SECURITY_HEADERS, ...res.extraHeaders }).end();
  const id = (params) => params.id;
  const bool = (q, name) => q.get(name) === 'true' || q.get(name) === '1';

  const router = createRouter()
    .get('/api/health', ({ res }) => sendJson(res, 200, { status: 'ok', limits: storage.limits, thumbnails, kinds: KINDS, protected: Boolean(adminKey) }))
    .get('/api/openapi.json', ({ res }) => sendJson(res, 200, openApiSpec, { 'Cache-Control': 'public, max-age=3600' }))
    .get('/api/me', ({ req, res }) => {
      const k = keyOf(req);
      if (!k) throw new HttpError(401, 'missing_key', 'Envie o token no cabeçalho X-Api-Key.');
      if (isAdminKey(String(k))) return sendJson(res, 200, { role: 'admin' });
      const u = storage.authenticate(String(k));
      if (!u) throw new HttpError(401, 'invalid_key', 'Token inválido.');
      return sendJson(res, 200, { role: 'user', user: storage.me(u), limits: storage.limits });
    })

    // ------------------------------------------------------------ envio em partes
    .get('/api/uploads', user(({ res, user: u }) => sendJson(res, 200, { items: storage.listUploads(u) })))
    .post('/api/uploads', user(async ({ req, res, user: u }) => sendJson(res, 201, await storage.createUpload(u, await readJson(req)))))
    .get('/api/uploads/:id', user(({ res, params, user: u }) => sendJson(res, 200, storage.uploadStatus(u, id(params)))))
    .patch(
      '/api/uploads/:id',
      user(async ({ req, res, params, user: u }) => {
        const type = String(req.headers['content-type'] ?? '');
        // tipo binário exigido: formulário de outro site não consegue mandar sem preflight de CORS
        if (!/^application\/(offset\+)?octet-stream\b/.test(type)) throw new HttpError(415, 'unsupported_media_type', 'Envie a parte com Content-Type: application/offset+octet-stream.');
        const offset = req.headers['upload-offset'] === undefined ? NaN : Number(req.headers['upload-offset']);
        const length = req.headers['content-length'] === undefined ? NaN : Number(req.headers['content-length']);
        const r = await storage.writeChunk(u, id(params), { offset, length, checksum: req.headers['upload-checksum'] ?? null, body: req });
        if (r.file) return sendJson(res, 201, { status: 'complete', file: r.file });
        return sendJson(res, 200, { status: 'partial', upload: r.upload }, { 'Upload-Offset': String(r.upload.received) });
      }),
    )
    .delete(
      '/api/uploads/:id',
      user(async ({ res, params, user: u }) => {
        await storage.cancelUpload(u, id(params));
        noContent(res);
      }),
    )

    // ------------------------------------------------------------ arquivos
    .get(
      '/api/files',
      user(({ res, query, user: u }) =>
        sendJson(res, 200, storage.listFiles(u, { q: (query.get('q') ?? '').trim().slice(0, 100), kind: query.get('kind') || '', sort: query.get('sort') || 'recent', trash: bool(query, 'trash'), page: intParam(query, 'page', { min: 1, max: 10_000, fallback: 1 }), pageSize: intParam(query, 'pageSize', { min: 1, max: 200, fallback: 60 }) })),
      ),
    )
    .get('/api/files/:id', user(({ res, params, user: u }) => sendJson(res, 200, storage.getFile(u, id(params)))))
    .patch('/api/files/:id', user(async ({ req, res, params, user: u }) => sendJson(res, 200, storage.renameFile(u, id(params), await readJson(req)))))
    .delete('/api/files/:id', user(({ res, params, user: u }) => sendJson(res, 200, storage.trashFile(u, id(params)))))
    .post('/api/files/:id/restore', user(({ res, params, user: u }) => sendJson(res, 200, storage.restoreFile(u, id(params)))))
    .delete(
      '/api/files/:id/permanent',
      user(async ({ res, params, user: u }) => {
        await storage.deleteForever(u, id(params));
        noContent(res);
      }),
    )
    .post('/api/trash/empty', user(async ({ res, user: u }) => sendJson(res, 200, await storage.emptyTrash(u))))
    .post('/api/files/:id/links', user(async ({ req, res, params, user: u }) => sendJson(res, 201, storage.createLink(u, id(params), req.headers['content-type'] ? ((await readJson(req)) ?? {}) : {}))))
    .delete('/api/links/:id', user(({ res, params, user: u }) => sendJson(res, 200, storage.revokeLink(u, id(params)))))

    // ------------------------------------------------------------ administração
    .get('/api/admin/users', admin(({ res }) => sendJson(res, 200, { items: storage.listUsers() })))
    .post('/api/admin/users', admin(async ({ req, res }) => sendJson(res, 201, storage.createUser(await readJson(req)))))
    .patch('/api/admin/users/:id', admin(async ({ req, res, params }) => sendJson(res, 200, storage.updateUser(params.id, await readJson(req)))))
    .post('/api/admin/users/:id/token', admin(({ res, params }) => sendJson(res, 200, storage.rotateToken(params.id))))
    .get('/api/admin/overview', admin(({ res }) => sendJson(res, 200, storage.overview())))
    .post('/api/admin/cleanup', admin(async ({ res }) => sendJson(res, 200, await storage.cleanup())));

  /** /s/, /d/, /v/ e /t/: entrega o arquivo com faixas (Range), sem farejar tipo e em sandbox. */
  async function serveSigned(req, res, url) {
    const m = /^\/([sdvt])\/([a-z2-9]{16})\/(\d+)\/([\w-]+)$/.exec(url.pathname);
    if (!m || !['GET', 'HEAD'].includes(req.method)) return false;
    const page = (status, title, text) => {
      res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
      res.end(req.method === 'HEAD' ? undefined : PAGE(title, text));
    };
    let target;
    try {
      // link compartilhado só com GET: um HEAD (pré-visualização de mensageiros) não gasta download
      if (req.method === 'HEAD' && m[1] === 's') {
        res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET' }).end();
        return true;
      }
      target = storage.resolveSigned(m[1], m[2], m[3], m[4]);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      const titles = { 403: 'Link inválido', 404: 'Arquivo não encontrado', 410: 'Link indisponível' };
      page(error.status, titles[error.status] ?? 'Não foi possível abrir', error.message);
      return true;
    }
    let size = target.size;
    try {
      size = (await stat(target.path)).size;
    } catch {
      page(404, 'Arquivo não encontrado', 'O arquivo não está mais disponível.');
      return true;
    }
    const range = req.headers.range ? parseRange(req.headers.range, size) : null;
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': target.mime.startsWith('text/') || target.mime === 'application/json' ? `${target.mime}; charset=utf-8` : target.mime,
      'Content-Disposition': contentDisposition(target.name, target.inline),
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
      'Cache-Control': m[1] === 't' ? 'private, max-age=3600' : 'private, no-store',
      'Accept-Ranges': 'bytes',
    };
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }).end();
      return true;
    }
    if (range) {
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': String(range.end - range.start + 1) });
      if (req.method === 'HEAD') res.end();
      else createReadStream(target.path, { start: range.start, end: range.end }).pipe(res);
      return true;
    }
    res.writeHead(200, { ...headers, 'Content-Length': String(size) });
    if (req.method === 'HEAD') res.end();
    else createReadStream(target.path).pipe(res);
    return true;
  }

  return createHttpServer({ router, staticDir, fallback: serveSigned, corsOrigins, rateLimit, trustProxy, now: () => now().getTime() });
}
