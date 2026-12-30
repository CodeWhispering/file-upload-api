/**
 * Arquivos: usuários com cota, envios em partes (retomáveis), arquivos com tipo detectado pelo
 * conteúdo, miniaturas, lixeira, links temporários assinados e limpeza automática.
 *
 * No disco:
 *   <dir>/uploads/<id>.part   envio em andamento (escrito na posição de cada parte)
 *   <dir>/files/<user>/<id>   arquivo pronto (sem extensão: o nome fica no banco)
 *   <dir>/thumbs/<id>.webp    miniatura de imagem
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openDatabase, transaction } from './db.js';
import { HttpError } from './http.js';
import { ALWAYS_BLOCKED, KINDS, TYPES, detectType, extensionMatches, formatBytes, safeName } from './shared/filetype.js';
import { cleanLine } from './shared/text.js';

const MB = 1024 * 1024;
const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const MIGRATIONS = [
  `CREATE TABLE users (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL,
     token_hash TEXT NOT NULL UNIQUE,
     token_hint TEXT NOT NULL,
     quota INTEGER NOT NULL,
     active INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL
   );
   CREATE TABLE uploads (
     id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users (id),
     name TEXT NOT NULL,
     size INTEGER NOT NULL,
     received INTEGER NOT NULL DEFAULT 0,
     sha256 TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE files (
     id TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users (id),
     name TEXT NOT NULL,
     size INTEGER NOT NULL,
     type_id TEXT NOT NULL,
     mime TEXT NOT NULL,
     kind TEXT NOT NULL,
     sha256 TEXT NOT NULL,
     width INTEGER,
     height INTEGER,
     has_thumb INTEGER NOT NULL DEFAULT 0,
     downloads INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     deleted_at TEXT
   );
   CREATE INDEX files_user ON files (user_id, deleted_at);
   CREATE TABLE links (
     id TEXT PRIMARY KEY,
     file_id TEXT NOT NULL REFERENCES files (id),
     expires_at TEXT NOT NULL,
     max_downloads INTEGER,
     downloads INTEGER NOT NULL DEFAULT 0,
     inline INTEGER NOT NULL DEFAULT 0,
     revoked INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL
   );
   CREATE INDEX links_file ON links (file_id);`,
];

const invalid = (fields) => new HttpError(422, 'validation_failed', 'Confira os campos destacados.', fields);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const newId = (n = 16) => [...randomBytes(n)].map((b) => ID_ALPHABET[b % ID_ALPHABET.length]).join('');
const ID_RE = /^[a-z2-9]{16}$/;

/**
 * @param {object} o
 * @param {string} o.dir pasta dos arquivos
 * @param {string} [o.database] ":memory:" nos testes
 * @param {string} o.secret assina os links
 * @param {() => Date} [o.now]
 * @param {number} [o.chunkSize] bytes por parte (o cliente pode mandar menos)
 * @param {number} [o.maxFileSize]
 * @param {string[]} [o.allowedKinds]
 * @param {number} [o.uploadTtlHours] envio parado há mais tempo é descartado
 * @param {number} [o.trashDays] lixeira esvazia sozinha depois disso
 * @param {(input: string, output: string) => Promise<{ width: number, height: number }|null>} [o.thumbnail]
 */
export async function createStorage({ dir, database = join(dir, 'files.db'), secret, now = () => new Date(), chunkSize = 5 * MB, maxFileSize = 512 * MB, allowedKinds = ['image', 'pdf', 'document', 'spreadsheet', 'presentation', 'archive', 'audio', 'video', 'text'], uploadTtlHours = 24, trashDays = 7, thumbnail = null }) {
  if (!secret || secret.length < 32) throw new Error('secret precisa ter pelo menos 32 caracteres');
  for (const sub of ['uploads', 'files', 'thumbs']) await mkdir(join(dir, sub), { recursive: true });
  const db = openDatabase(database, MIGRATIONS);
  const run = (fn) => transaction(db, fn);
  const stamp = () => now().toISOString();
  const later = (ms) => new Date(now().getTime() + ms).toISOString();
  const allowed = allowedKinds.filter((k) => !ALWAYS_BLOCKED.includes(k));
  const busy = new Set(); // envios recebendo uma parte agora (uma por vez)
  const paths = {
    part: (id) => join(dir, 'uploads', `${id}.part`),
    file: (userId, id) => join(dir, 'files', String(userId), id),
    thumb: (id) => join(dir, 'thumbs', `${id}.webp`),
  };

  // ------------------------------------------------------------------ assinatura dos endereços
  /** /<prefixo>/<id>/<expira em segundos>/<assinatura>: vale sozinho, sem login, até expirar. */
  const signature = (prefix, id, exp) => createHmac('sha256', secret).update(`${prefix}:${id}:${exp}`).digest('base64url').slice(0, 27);
  function signedPath(prefix, id, ttlMs) {
    const exp = Math.floor((now().getTime() + ttlMs) / 1000);
    return `/${prefix}/${id}/${exp}/${signature(prefix, id, exp)}`;
  }
  function verifySigned(prefix, id, exp, sig) {
    if (!/^\d{10}$/.test(exp) || !/^[\w-]{27}$/.test(sig)) return 'invalid';
    const a = Buffer.from(sig);
    const b = Buffer.from(signature(prefix, id, exp));
    if (!timingSafeEqual(a, b)) return 'invalid';
    if (Number(exp) * 1000 < now().getTime()) return 'expired';
    return 'ok';
  }

  // ------------------------------------------------------------------ usuários e chaves
  function authenticate(token) {
    const u = db.prepare('SELECT * FROM users WHERE token_hash = ?').get(sha(`token:${token}`));
    if (!u) return null;
    if (!u.active) throw new HttpError(403, 'user_disabled', 'Este usuário foi desativado.');
    return u;
  }
  const usage = (userId) => {
    const f = db.prepare('SELECT COALESCE(SUM(size), 0) AS used, COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN size END), 0) AS trash, COUNT(*) AS files FROM files WHERE user_id = ?').get(userId);
    const r = db.prepare('SELECT COALESCE(SUM(size), 0) AS reserved, COUNT(*) AS uploads FROM uploads WHERE user_id = ?').get(userId);
    return { used: f.used, trash: f.trash, files: f.files, reserved: r.reserved, uploads: r.uploads };
  };
  function presentUser(u) {
    const s = usage(u.id);
    return { id: u.id, name: u.name, quota: u.quota, active: Boolean(u.active), tokenHint: `…${u.token_hint}`, createdAt: u.created_at, ...s, available: Math.max(0, u.quota - s.used - s.reserved) };
  }
  function userInput(input, errors, { partial = false } = {}) {
    const out = {};
    if (!partial || input?.name !== undefined) {
      const name = cleanLine(input?.name ?? '');
      if (name.length < 2 || name.length > 60) errors.name = 'Nome de 2 a 60 caracteres.';
      out.name = name;
    }
    if (!partial || input?.quotaMb !== undefined) {
      const q = Number(input?.quotaMb);
      if (!Number.isFinite(q) || q < 1 || q > 1_000_000) errors.quotaMb = 'Cota de 1 MB a 1.000.000 MB.';
      out.quota = Math.round(q * MB);
    }
    return out;
  }
  function issueToken() {
    const token = `bau_${randomBytes(24).toString('base64url')}`;
    return { token, hash: sha(`token:${token}`), hint: token.slice(-4) };
  }
  const userRow = (id) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
    if (!u) throw new HttpError(404, 'not_found', 'Usuário não encontrado.');
    return u;
  };
  function createUser(input) {
    const errors = {};
    const v = userInput(input, errors);
    if (Object.keys(errors).length) throw invalid(errors);
    const t = issueToken();
    const r = db.prepare('INSERT INTO users (name, token_hash, token_hint, quota, created_at) VALUES (?, ?, ?, ?, ?)').run(v.name, t.hash, t.hint, v.quota, stamp());
    return { user: presentUser(userRow(Number(r.lastInsertRowid))), token: t.token };
  }
  function updateUser(id, input) {
    const u = userRow(id);
    const errors = {};
    const v = userInput(input, errors, { partial: true });
    if (input?.active !== undefined && typeof input.active !== 'boolean') errors.active = 'Use true ou false.';
    if (Object.keys(errors).length) throw invalid(errors);
    db.prepare('UPDATE users SET name = COALESCE(?, name), quota = COALESCE(?, quota), active = COALESCE(?, active) WHERE id = ?').run(v.name ?? null, v.quota ?? null, input?.active === undefined ? null : input.active ? 1 : 0, u.id);
    return presentUser(userRow(u.id));
  }
  function rotateToken(id) {
    const u = userRow(id);
    const t = issueToken();
    db.prepare('UPDATE users SET token_hash = ?, token_hint = ? WHERE id = ?').run(t.hash, t.hint, u.id);
    return { user: presentUser(userRow(u.id)), token: t.token };
  }
  const listUsers = () => db.prepare('SELECT * FROM users ORDER BY name').all().map(presentUser);

  // ------------------------------------------------------------------ envio em partes
  function presentUpload(u) {
    return { id: u.id, name: u.name, size: u.size, received: u.received, chunkSize, progress: u.size ? u.received / u.size : 1, createdAt: u.created_at, updatedAt: u.updated_at, expiresAt: new Date(Date.parse(u.updated_at) + uploadTtlHours * 3_600_000).toISOString() };
  }
  async function createUpload(user, input) {
    const errors = {};
    const name = safeName(input?.name);
    if (!name) errors.name = 'Informe o nome do arquivo.';
    const size = Number(input?.size);
    if (!Number.isInteger(size) || size < 1) errors.size = 'Tamanho em bytes, maior que zero.';
    else if (size > maxFileSize) errors.size = `Arquivo de até ${formatBytes(maxFileSize)} (este tem ${formatBytes(size)}).`;
    const sum = input?.sha256 ? String(input.sha256).toLowerCase() : null;
    if (sum && !/^[0-9a-f]{64}$/.test(sum)) errors.sha256 = 'SHA-256 em hexadecimal (64 caracteres).';
    if (Object.keys(errors).length) throw invalid(errors);
    const id = newId();
    run(() => {
      const u = presentUser(user);
      if (size > u.available) throw new HttpError(413, 'quota_exceeded', `Sem espaço: este arquivo tem ${formatBytes(size)} e restam ${formatBytes(u.available)} da sua cota de ${formatBytes(u.quota)}.`, { available: u.available, quota: u.quota, size });
      db.prepare('INSERT INTO uploads (id, user_id, name, size, sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, user.id, name, size, sum, stamp(), stamp());
    });
    await writeFile(paths.part(id), '');
    return presentUpload(uploadRow(user, id));
  }
  function uploadRow(user, id) {
    const u = ID_RE.test(id) ? db.prepare('SELECT * FROM uploads WHERE id = ? AND user_id = ?').get(id, user.id) : null;
    if (!u) throw new HttpError(404, 'upload_not_found', 'Envio não encontrado: pode ter expirado ou sido cancelado. Comece de novo.');
    return u;
  }
  const uploadStatus = (user, id) => presentUpload(uploadRow(user, id));
  const listUploads = (user) => db.prepare('SELECT * FROM uploads WHERE user_id = ? ORDER BY created_at').all(user.id).map(presentUpload);

  /**
   * Recebe uma parte. O cliente diz onde ela começa (Upload-Offset); se não bater com o que já
   * chegou, a resposta 409 traz o offset certo para continuar. A parte só conta depois de
   * chegar inteira (e conferir o SHA-256, se veio no cabeçalho Upload-Checksum).
   * @param {import('node:stream').Readable} body
   */
  async function writeChunk(user, id, { offset, length, checksum = null, body }) {
    const u = uploadRow(user, id);
    if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, 'invalid_offset', 'Cabeçalho Upload-Offset ausente ou inválido.');
    if (!Number.isInteger(length) || length < 1) throw new HttpError(411, 'length_required', 'Envie o Content-Length da parte.');
    if (length > chunkSize) throw new HttpError(413, 'chunk_too_large', `Cada parte pode ter até ${formatBytes(chunkSize)}.`, { chunkSize });
    if (offset !== u.received) throw new HttpError(409, 'offset_mismatch', `O envio está em ${u.received} bytes; continue de lá.`, { received: u.received });
    if (offset + length > u.size) throw new HttpError(413, 'beyond_size', 'Esta parte passa do tamanho declarado do arquivo.', { received: u.received, size: u.size });
    let expected = null;
    if (checksum) {
      const m = /^sha256 ([A-Za-z0-9+/]{43}=)$/.exec(checksum);
      if (!m) throw new HttpError(400, 'invalid_checksum', 'Upload-Checksum deve ser "sha256 <base64>".');
      expected = m[1];
    }
    if (busy.has(id)) throw new HttpError(409, 'busy', 'Já há uma parte deste envio chegando. Espere ela terminar.', { received: u.received });
    busy.add(id);
    try {
      const hash = createHash('sha256');
      let got = 0;
      await new Promise((resolve, reject) => {
        const out = createWriteStream(paths.part(id), { flags: 'r+', start: offset });
        body.on('data', (chunk) => {
          got += chunk.length;
          if (got > length) {
            body.destroy();
            out.destroy();
            reject(new HttpError(400, 'length_mismatch', 'A parte veio maior que o Content-Length.'));
            return;
          }
          hash.update(chunk);
          if (!out.write(chunk)) body.pause();
        });
        out.on('drain', () => body.resume());
        body.on('end', () => out.end());
        body.on('aborted', () => (out.destroy(), reject(new HttpError(400, 'aborted', 'A conexão caiu no meio da parte.'))));
        body.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
      });
      if (got !== length) throw new HttpError(400, 'length_mismatch', `A parte chegou com ${got} de ${length} bytes. Mande de novo a partir de ${u.received}.`, { received: u.received });
      if (expected && hash.digest('base64') !== expected) throw new HttpError(460, 'checksum_mismatch', 'A parte chegou corrompida (SHA-256 diferente). Mande de novo.', { received: u.received });
      const received = offset + got;
      db.prepare('UPDATE uploads SET received = ?, updated_at = ? WHERE id = ?').run(received, stamp(), id);
      if (received < u.size) return { upload: presentUpload(uploadRow(user, id)), file: null };
      return { upload: null, file: await finalize(user, uploadRow(user, id)) };
    } finally {
      busy.delete(id);
    }
  }

  async function discardUpload(id) {
    db.prepare('DELETE FROM uploads WHERE id = ?').run(id);
    await rm(paths.part(id), { force: true });
  }

  /** Arquivo completo: confere tipo real, SHA-256 e cota; move para o lugar e gera a miniatura. */
  async function finalize(user, u) {
    const part = paths.part(u.id);
    await truncate(part, u.size);
    const head = Buffer.alloc(Math.min(8192, u.size));
    const fh = await open(part, 'r');
    try {
      await fh.read(head, 0, head.length, 0);
    } finally {
      await fh.close();
    }
    const type = detectType(head, u.name);
    if (ALWAYS_BLOCKED.includes(type.kind) || !allowed.includes(type.kind)) {
      await discardUpload(u.id);
      const why = ALWAYS_BLOCKED.includes(type.kind) ? 'não é aceito por segurança' : type.kind === 'unknown' ? 'não foi reconhecido' : 'não é aceito neste servidor';
      throw new HttpError(415, 'type_not_allowed', `O conteúdo de "${u.name}" é ${type.label.toLowerCase()} e ${why}.`, { detected: type.label, kind: type.kind, allowed: allowed.map((k) => KINDS[k]) });
    }
    const digest = await hashFile(part);
    if (u.sha256 && digest !== u.sha256) {
      await discardUpload(u.id);
      throw new HttpError(422, 'checksum_mismatch', 'O arquivo completo não bate com o SHA-256 informado no início. Envie de novo.', { expected: u.sha256, got: digest });
    }
    const id = newId();
    const target = paths.file(user.id, id);
    await mkdir(join(dir, 'files', String(user.id)), { recursive: true });
    await rename(part, target);
    let dims = null;
    if (type.kind === 'image' && type.id !== 'svg' && thumbnail) {
      try {
        dims = await thumbnail(target, paths.thumb(id));
      } catch {
        dims = null; // imagem que o decodificador não lê (HEIC, arquivo danificado): fica sem miniatura
      }
    }
    // nome com a extensão do conteúdo real, se a pessoa mandou "foto.jpg" que é PNG
    const name = extensionMatches(type, u.name) ? u.name : `${u.name.replace(/\.[^.]{1,8}$/, '')}.${type.ext}`;
    run(() => {
      db.prepare('DELETE FROM uploads WHERE id = ?').run(u.id);
      db.prepare('INSERT INTO files (id, user_id, name, size, type_id, mime, kind, sha256, width, height, has_thumb, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, user.id, name, u.size, type.id, type.mime, type.kind, digest, dims?.width ?? null, dims?.height ?? null, dims ? 1 : 0, stamp());
    });
    return presentFile(fileRow(user, id), { renamedFrom: name === u.name ? null : u.name });
  }

  function hashFile(path) {
    return new Promise((resolve, reject) => {
      const h = createHash('sha256');
      createReadStream(path)
        .on('data', (c) => h.update(c))
        .on('end', () => resolve(h.digest('hex')))
        .on('error', reject);
    });
  }

  async function cancelUpload(user, id) {
    uploadRow(user, id);
    if (busy.has(id)) throw new HttpError(409, 'busy', 'Há uma parte chegando agora. Tente cancelar de novo em instantes.');
    await discardUpload(id);
  }

  // ------------------------------------------------------------------ arquivos
  function fileRow(user, id) {
    const f = ID_RE.test(id) ? db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(id, user.id) : null;
    if (!f) throw new HttpError(404, 'not_found', 'Arquivo não encontrado.');
    return f;
  }
  function presentFile(f, extra = {}) {
    return {
      id: f.id,
      name: f.name,
      size: f.size,
      mime: f.mime,
      kind: f.kind,
      kindLabel: KINDS[f.kind],
      typeLabel: TYPES[f.type_id]?.label ?? KINDS[f.kind],
      sha256: f.sha256,
      width: f.width,
      height: f.height,
      downloads: f.downloads,
      createdAt: f.created_at,
      deletedAt: f.deleted_at,
      purgeAt: f.deleted_at ? new Date(Date.parse(f.deleted_at) + trashDays * 86_400_000).toISOString() : null,
      thumbnailUrl: f.has_thumb ? signedPath('t', f.id, 3_600_000) : null,
      ...extra,
    };
  }

  const SORTS = { recent: 'created_at DESC', oldest: 'created_at ASC', name: 'name COLLATE NOCASE ASC', size: 'size DESC' };
  function listFiles(user, { q = '', kind = '', sort = 'recent', trash = false, page = 1, pageSize = 60 } = {}) {
    if (!Object.hasOwn(SORTS, sort)) throw new HttpError(400, 'invalid_parameter', `"sort" deve ser um de: ${Object.keys(SORTS).join(', ')}.`);
    if (kind && !Object.hasOwn(KINDS, kind)) throw new HttpError(400, 'invalid_parameter', `"kind" deve ser um de: ${Object.keys(KINDS).join(', ')}.`);
    const where = ['user_id = ?', trash ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL'];
    const args = [user.id];
    if (q) {
      where.push('name LIKE ?');
      args.push(`%${q.replace(/[%_]/g, (c) => `\\${c}`)}%`);
      where[where.length - 1] += " ESCAPE '\\'";
    }
    if (kind) {
      where.push('kind = ?');
      args.push(kind);
    }
    const sql = `FROM files WHERE ${where.join(' AND ')}`;
    const total = db.prepare(`SELECT COUNT(*) AS n ${sql}`).get(...args).n;
    const items = db.prepare(`SELECT * ${sql} ORDER BY ${SORTS[sort]} LIMIT ? OFFSET ?`).all(...args, pageSize, (page - 1) * pageSize).map((f) => presentFile(f));
    const kinds = db.prepare(`SELECT kind, COUNT(*) AS n FROM files WHERE user_id = ? AND deleted_at ${trash ? 'IS NOT NULL' : 'IS NULL'} GROUP BY kind`).all(user.id);
    return { items, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)), kinds: Object.fromEntries(kinds.map((k) => [k.kind, k.n])) };
  }

  function presentLink(l) {
    const state = l.revoked ? 'revoked' : Date.parse(l.expires_at) <= now().getTime() ? 'expired' : l.max_downloads !== null && l.downloads >= l.max_downloads ? 'used' : 'active';
    const exp = Math.floor(Date.parse(l.expires_at) / 1000);
    return { id: l.id, url: `/s/${l.id}/${exp}/${signature('s', l.id, exp)}`, expiresAt: l.expires_at, maxDownloads: l.max_downloads, downloads: l.downloads, inline: Boolean(l.inline), state, createdAt: l.created_at };
  }
  function getFile(user, id) {
    const f = fileRow(user, id);
    const links = db.prepare('SELECT * FROM links WHERE file_id = ? ORDER BY created_at DESC').all(f.id).map(presentLink);
    return presentFile(f, { links, downloadUrl: f.deleted_at ? null : signedPath('d', f.id, 10 * 60_000), viewUrl: f.deleted_at || !inlineSafe(f) ? null : `${signedPath('v', f.id, 10 * 60_000)}` });
  }
  function renameFile(user, id, input) {
    const f = fileRow(user, id);
    const name = safeName(input?.name);
    if (!name) throw invalid({ name: 'Informe o nome.' });
    const type = { id: f.type_id, ...TYPES[f.type_id] };
    const fixed = extensionMatches(type, name) ? name : `${name}.${type.ext}`;
    db.prepare('UPDATE files SET name = ? WHERE id = ?').run(fixed, f.id);
    return getFile(user, id);
  }
  function trashFile(user, id) {
    const f = fileRow(user, id);
    if (!f.deleted_at) {
      db.prepare('UPDATE files SET deleted_at = ? WHERE id = ?').run(stamp(), f.id);
      db.prepare('UPDATE links SET revoked = 1 WHERE file_id = ?').run(f.id); // na lixeira, ninguém baixa
    }
    return presentFile(fileRow(user, id));
  }
  function restoreFile(user, id) {
    const f = fileRow(user, id);
    if (!f.deleted_at) return presentFile(f);
    // a cota já contava o arquivo da lixeira: restaurar não muda o espaço usado
    db.prepare('UPDATE files SET deleted_at = NULL WHERE id = ?').run(f.id);
    return presentFile(fileRow(user, id));
  }
  async function purge(f) {
    run(() => {
      db.prepare('DELETE FROM links WHERE file_id = ?').run(f.id);
      db.prepare('DELETE FROM files WHERE id = ?').run(f.id);
    });
    await rm(paths.file(f.user_id, f.id), { force: true });
    await rm(paths.thumb(f.id), { force: true });
  }
  async function deleteForever(user, id) {
    const f = fileRow(user, id);
    if (!f.deleted_at) throw new HttpError(409, 'not_in_trash', 'Mande para a lixeira antes de apagar de vez.');
    await purge(f);
  }
  async function emptyTrash(user) {
    const rows = db.prepare('SELECT * FROM files WHERE user_id = ? AND deleted_at IS NOT NULL').all(user.id);
    for (const f of rows) await purge(f);
    return { deleted: rows.length, freed: rows.reduce((s, f) => s + f.size, 0) };
  }

  // ------------------------------------------------------------------ links temporários
  function createLink(user, id, input) {
    const f = fileRow(user, id);
    if (f.deleted_at) throw new HttpError(409, 'in_trash', 'O arquivo está na lixeira.');
    const errors = {};
    const minutes = Number(input?.expiresInMinutes ?? 60 * 24);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 30 * 24 * 60) errors.expiresInMinutes = 'Validade de 5 minutos a 30 dias.';
    let max = null;
    if (input?.maxDownloads !== undefined && input?.maxDownloads !== null && input?.maxDownloads !== '') {
      max = Number(input.maxDownloads);
      if (!Number.isInteger(max) || max < 1 || max > 10_000) errors.maxDownloads = 'De 1 a 10.000 downloads, ou vazio para sem limite.';
    }
    if (Object.keys(errors).length) throw invalid(errors);
    const linkId = newId();
    // o prazo fica em segundos inteiros: é o que vai assinado no endereço
    const expires = new Date(Math.floor((now().getTime() + minutes * 60_000) / 1000) * 1000).toISOString();
    db.prepare('INSERT INTO links (id, file_id, expires_at, max_downloads, inline, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(linkId, f.id, expires, max, input?.inline && inlineSafe(f) ? 1 : 0, stamp());
    return presentLink(db.prepare('SELECT * FROM links WHERE id = ?').get(linkId));
  }
  function revokeLink(user, linkId) {
    const l = ID_RE.test(linkId) ? db.prepare('SELECT l.* FROM links l JOIN files f ON f.id = l.file_id WHERE l.id = ? AND f.user_id = ?').get(linkId, user.id) : null;
    if (!l) throw new HttpError(404, 'not_found', 'Link não encontrado.');
    db.prepare('UPDATE links SET revoked = 1 WHERE id = ?').run(l.id);
    return presentLink({ ...l, revoked: 1 });
  }

  /**
   * Endereços assinados, sem login:
   *   s = link compartilhado (conta downloads e respeita limite e revogação)
   *   d = download do dono · v = ver no navegador (dono) · t = miniatura
   * @returns {{ path: string, size: number, mime: string, name: string, inline: boolean }}
   */
  function resolveSigned(prefix, id, exp, sig) {
    const verdict = ID_RE.test(id) ? verifySigned(prefix, id, exp, sig) : 'invalid';
    if (verdict === 'invalid') throw new HttpError(403, 'invalid_signature', 'Link inválido.');
    if (verdict === 'expired') throw new HttpError(410, 'expired', 'Este link expirou.');
    if (prefix === 's') {
      return run(() => {
        const l = db.prepare('SELECT * FROM links WHERE id = ?').get(id);
        const f = l && db.prepare('SELECT * FROM files WHERE id = ?').get(l.file_id);
        if (!l || !f || l.revoked || f.deleted_at) throw new HttpError(410, 'revoked', 'Este link foi desativado por quem compartilhou.');
        if (l.max_downloads !== null && l.downloads >= l.max_downloads) throw new HttpError(410, 'used', 'Este link já atingiu o limite de downloads.');
        db.prepare('UPDATE links SET downloads = downloads + 1 WHERE id = ?').run(l.id);
        db.prepare('UPDATE files SET downloads = downloads + 1 WHERE id = ?').run(f.id);
        return { path: paths.file(f.user_id, f.id), size: f.size, mime: f.mime, name: f.name, inline: Boolean(l.inline) };
      });
    }
    const f = db.prepare('SELECT * FROM files WHERE id = ?').get(id);
    if (!f || (f.deleted_at && prefix !== 't')) throw new HttpError(404, 'not_found', 'Arquivo não encontrado.');
    if (prefix === 't') {
      if (!f.has_thumb) throw new HttpError(404, 'not_found', 'Sem miniatura.');
      return { path: paths.thumb(f.id), size: null, mime: 'image/webp', name: `${f.id}.webp`, inline: true };
    }
    return { path: paths.file(f.user_id, f.id), size: f.size, mime: f.mime, name: f.name, inline: prefix === 'v' && inlineSafe(f) };
  }

  // ------------------------------------------------------------------ limpeza
  /**
   * Envios parados há mais de uploadTtlHours, lixeira mais velha que trashDays, links vencidos
   * há mais de 30 dias e arquivos no disco sem registro no banco (sobras de queda do servidor).
   */
  async function cleanup() {
    const out = { uploads: 0, trash: 0, freed: 0, links: 0, orphans: 0 };
    const staleBefore = new Date(now().getTime() - uploadTtlHours * 3_600_000).toISOString();
    for (const u of db.prepare('SELECT id FROM uploads WHERE updated_at < ?').all(staleBefore)) {
      if (busy.has(u.id)) continue;
      await discardUpload(u.id);
      out.uploads += 1;
    }
    const trashBefore = new Date(now().getTime() - trashDays * 86_400_000).toISOString();
    for (const f of db.prepare('SELECT * FROM files WHERE deleted_at IS NOT NULL AND deleted_at < ?').all(trashBefore)) {
      await purge(f);
      out.trash += 1;
      out.freed += f.size;
    }
    out.links = db.prepare('DELETE FROM links WHERE expires_at < ?').run(new Date(now().getTime() - 30 * 86_400_000).toISOString()).changes;
    // sobras: .part sem envio, arquivo sem registro, miniatura sem arquivo
    const known = new Set(db.prepare('SELECT id FROM files').all().map((r) => r.id));
    const uploading = new Set(db.prepare('SELECT id FROM uploads').all().map((r) => r.id));
    for (const name of await readdir(join(dir, 'uploads'))) {
      if (!uploading.has(name.replace(/\.part$/, ''))) {
        await rm(join(dir, 'uploads', name), { force: true });
        out.orphans += 1;
      }
    }
    for (const userDir of await readdir(join(dir, 'files'))) {
      for (const name of await readdir(join(dir, 'files', userDir)).catch(() => [])) {
        if (!known.has(name)) {
          await rm(join(dir, 'files', userDir, name), { force: true });
          out.orphans += 1;
        }
      }
    }
    for (const name of await readdir(join(dir, 'thumbs'))) {
      if (!known.has(name.replace(/\.webp$/, ''))) {
        await rm(join(dir, 'thumbs', name), { force: true });
        out.orphans += 1;
      }
    }
    return out;
  }

  /** Visão geral para o administrador. */
  function overview() {
    const t = db.prepare('SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files').get();
    const byKind = db.prepare('SELECT kind, COUNT(*) AS n, SUM(size) AS bytes FROM files WHERE deleted_at IS NULL GROUP BY kind ORDER BY bytes DESC').all();
    const up = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(received), 0) AS bytes FROM uploads').get();
    return { files: t.files, bytes: t.bytes, uploads: up.n, uploadingBytes: up.bytes, byKind: byKind.map((k) => ({ kind: k.kind, label: KINDS[k.kind], files: k.n, bytes: k.bytes })), limits: { chunkSize, maxFileSize, allowedKinds: allowed, uploadTtlHours, trashDays } };
  }

  return {
    limits: { chunkSize, maxFileSize, allowedKinds: allowed, uploadTtlHours, trashDays },
    authenticate,
    me: (user) => presentUser(user),
    createUser,
    updateUser,
    rotateToken,
    listUsers,
    createUpload,
    uploadStatus,
    listUploads,
    writeChunk,
    cancelUpload,
    listFiles,
    getFile,
    renameFile,
    trashFile,
    restoreFile,
    deleteForever,
    emptyTrash,
    createLink,
    revokeLink,
    resolveSigned,
    cleanup,
    overview,
    close: () => db.close(),
  };
}

/** Só estes tipos abrem no navegador; o resto sempre baixa (SVG pode ter script). */
const INLINE = new Set(['jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'pdf', 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'mp4', 'webm', 'txt', 'csv', 'md', 'json']);
const inlineSafe = (f) => INLINE.has(f.type_id);
