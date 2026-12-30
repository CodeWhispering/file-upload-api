import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUploadServer } from '../server/app.js';
import { createStorage } from '../server/storage.js';
import { makeThumbnail } from '../server/thumbnail.js';

const ADMIN = 'chave-do-administrador-123';
const KB = 1024;

/** Relógio parado (quinta, 3/12/2026, 10h em Brasília) que os testes adiantam. */
async function start({ chunkSize = 64 * KB, maxFileSize = 2 * 1024 * KB, allowedKinds } = {}) {
  const clock = { now: new Date('2026-12-03T13:00:00Z') };
  const dir = mkdtempSync(join(tmpdir(), 'bau-'));
  const storage = await createStorage({ dir, database: ':memory:', secret: 'segredo-de-teste-com-mais-de-32-caracteres', now: () => clock.now, chunkSize, maxFileSize, allowedKinds, thumbnail: makeThumbnail });
  const server = createUploadServer({ storage, adminKey: ADMIN, now: () => clock.now, rateLimit: { limit: 100_000, windowMs: 60_000 } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, { body, key, raw, headers = {} } = {}) => {
    const h = { ...headers };
    if (key) h['X-Api-Key'] = key;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(base + p, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const buf = Buffer.from(await res.arrayBuffer());
    let parsed = buf;
    if ((res.headers.get('content-type') ?? '').includes('json')) parsed = buf.length ? JSON.parse(buf.toString()) : null;
    return { status: res.status, headers: res.headers, body: parsed };
  };
  const chunk = (key, uploadId, data, offset, extra = {}) => call('PATCH', `/api/uploads/${uploadId}`, { key, raw: data, headers: { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), ...extra } });
  /** Envia o arquivo inteiro em partes; devolve a última resposta. */
  const upload = async (key, data, name, { sha256 } = {}) => {
    const u = await call('POST', '/api/uploads', { key, body: { name, size: data.length, sha256 } });
    if (u.status !== 201) return u;
    let r;
    for (let off = 0; off < data.length; off += u.body.chunkSize) r = await chunk(key, u.body.id, data.subarray(off, off + u.body.chunkSize), off);
    return r;
  };
  const user = async (name, quotaMb) => (await call('POST', '/api/admin/users', { key: ADMIN, body: { name, quotaMb } })).body;
  return { storage, clock, dir, base, call, chunk, upload, user, close: () => new Promise((r) => server.close(r)) };
}

const png = (w, h, color = '#3366cc') => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();

describe('usuários, cota e envio em partes', () => {
  let app;
  let ana;
  beforeAll(async () => {
    app = await start();
    ana = await app.user('Ana Ribeiro', 1); // 1 MB
  });
  afterAll(() => app.close());

  it('administrador cria usuário; o token aparece uma vez e só o hash fica guardado', async () => {
    expect(ana.token).toMatch(/^bau_[\w-]{32}$/);
    expect(ana.user).toMatchObject({ name: 'Ana Ribeiro', quota: 1024 * 1024, used: 0, available: 1024 * 1024, tokenHint: `…${ana.token.slice(-4)}` });
    expect((await app.call('GET', '/api/me', { key: ana.token })).body).toMatchObject({ role: 'user', user: { name: 'Ana Ribeiro' } });
    expect((await app.call('GET', '/api/me', { key: ADMIN })).body).toEqual({ role: 'admin' });
    expect((await app.call('GET', '/api/files', { key: ADMIN })).body.error.message).toMatch(/chave de administrador/);
    expect((await app.call('POST', '/api/admin/users', { key: ana.token, body: { name: 'X', quotaMb: 1 } })).body.error.code).toBe('invalid_key');
    expect((await app.call('POST', '/api/admin/users', { key: ADMIN, body: { name: 'X', quotaMb: 0 } })).body.error.details).toEqual({ name: 'Nome de 2 a 60 caracteres.', quotaMb: 'Cota de 1 MB a 1.000.000 MB.' });
  });

  it('imagem em 3 partes: tipo pelo conteúdo, SHA-256, miniatura e medidas', async () => {
    const img = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#cc5533' } }).jpeg({ quality: 95 }).toBuffer();
    const big = Buffer.concat([img]);
    const sum = createHash('sha256').update(big).digest('hex');
    const u = (await app.call('POST', '/api/uploads', { key: ana.token, body: { name: 'praia.jpeg', size: big.length, sha256: sum } })).body;
    expect(u).toMatchObject({ received: 0, chunkSize: 64 * KB });
    // a cota já reserva o tamanho inteiro
    expect((await app.call('GET', '/api/me', { key: ana.token })).body.user).toMatchObject({ reserved: big.length, uploads: 1 });
    const third = Math.ceil(big.length / 3);
    let r = await app.chunk(ana.token, u.id, big.subarray(0, third), 0);
    expect(r.body).toMatchObject({ status: 'partial', upload: { received: third } });
    expect(r.headers.get('upload-offset')).toBe(String(third));
    r = await app.chunk(ana.token, u.id, big.subarray(third, third * 2), third);
    r = await app.chunk(ana.token, u.id, big.subarray(third * 2), third * 2);
    expect(r.status).toBe(201);
    expect(r.body.file).toMatchObject({ name: 'praia.jpeg', size: big.length, mime: 'image/jpeg', kind: 'image', typeLabel: 'Imagem JPEG', sha256: sum, width: 900, height: 600, renamedFrom: null });
    expect(r.body.file.thumbnailUrl).toMatch(/^\/t\/[a-z2-9]{16}\/\d{10}\/[\w-]{27}$/);
    const thumb = await app.call('GET', r.body.file.thumbnailUrl);
    expect(thumb.headers.get('content-type')).toBe('image/webp');
    expect(await sharp(thumb.body).metadata()).toMatchObject({ width: 480, height: 320 });
  });

  it('retomar: offset errado devolve onde continuar; parte maior que o limite é recusada', async () => {
    const data = Buffer.alloc(150 * KB, 'a');
    const u = (await app.call('POST', '/api/uploads', { key: ana.token, body: { name: 'notas.txt', size: data.length } })).body;
    await app.chunk(ana.token, u.id, data.subarray(0, 64 * KB), 0);
    const wrong = await app.chunk(ana.token, u.id, data.subarray(0, 64 * KB), 0); // repetiu a primeira
    expect(wrong.status).toBe(409);
    expect(wrong.body.error).toMatchObject({ code: 'offset_mismatch', details: { received: 64 * KB } });
    expect((await app.call('GET', `/api/uploads/${u.id}`, { key: ana.token })).body.received).toBe(64 * KB);
    expect((await app.chunk(ana.token, u.id, Buffer.alloc(65 * KB), 64 * KB)).body.error.code).toBe('chunk_too_large');
    expect((await app.call('PATCH', `/api/uploads/${u.id}`, { key: ana.token, raw: 'x', headers: { 'Content-Type': 'text/plain', 'Upload-Offset': '0' } })).status).toBe(415);
    // parte corrompida no caminho: o servidor confere o SHA-256 da parte e não avança
    const bad = await app.chunk(ana.token, u.id, data.subarray(64 * KB, 128 * KB), 64 * KB, { 'Upload-Checksum': `sha256 ${createHash('sha256').update('outra coisa').digest('base64')}` });
    expect(bad.status).toBe(460);
    const good = await app.chunk(ana.token, u.id, data.subarray(64 * KB, 128 * KB), 64 * KB, { 'Upload-Checksum': `sha256 ${createHash('sha256').update(data.subarray(64 * KB, 128 * KB)).digest('base64')}` });
    expect(good.body.upload.received).toBe(128 * KB);
    const done = await app.chunk(ana.token, u.id, data.subarray(128 * KB), 128 * KB);
    expect(done.body.file).toMatchObject({ kind: 'text', mime: 'text/plain' });
    expect(done.body.file.thumbnailUrl).toBeNull();
  });

  it('cota: recusa o que não cabe e diz quanto resta', async () => {
    const me = (await app.call('GET', '/api/me', { key: ana.token })).body.user;
    const r = await app.call('POST', '/api/uploads', { key: ana.token, body: { name: 'video.mp4', size: me.available + 1 } });
    expect(r.status).toBe(413);
    expect(r.body.error).toMatchObject({ code: 'quota_exceeded', details: { available: me.available } });
    expect(r.body.error.message).toMatch(/^Sem espaço: este arquivo tem .* e restam .* da sua cota de 1 MB\.$/);
    const big = await app.call('POST', '/api/uploads', { key: ana.token, body: { name: 'enorme.zip', size: 3 * 1024 * KB } });
    expect(big.body.error.details.size).toBe('Arquivo de até 2 MB (este tem 3 MB).');
  });

  it('cancelar libera a reserva; o usuário não vê o envio de outro', async () => {
    const bia = await app.user('Bia', 5);
    const u = (await app.call('POST', '/api/uploads', { key: ana.token, body: { name: 'a.pdf', size: 1000 } })).body;
    expect((await app.call('GET', `/api/uploads/${u.id}`, { key: bia.token })).status).toBe(404);
    expect((await app.call('DELETE', `/api/uploads/${u.id}`, { key: ana.token })).status).toBe(204);
    expect((await app.call('GET', '/api/me', { key: ana.token })).body.user).toMatchObject({ reserved: 0, uploads: 0 });
  });
});

describe('o conteúdo manda, não a extensão', () => {
  let app;
  let key;
  beforeAll(async () => {
    app = await start({ allowedKinds: ['image', 'pdf', 'document', 'text'] });
    key = (await app.user('Caio', 10)).token;
  });
  afterAll(() => app.close());

  it('executável com nome de PDF é recusado e o envio é apagado do disco', async () => {
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(2000, 0x90)]);
    const r = await app.upload(key, exe, 'boleto-dezembro.pdf');
    expect(r.status).toBe(415);
    expect(r.body.error).toMatchObject({ code: 'type_not_allowed', message: 'O conteúdo de "boleto-dezembro.pdf" é programa do windows e não é aceito por segurança.', details: { kind: 'executable' } });
    expect(readdirSync(join(app.dir, 'uploads'))).toEqual([]);
    expect((await app.call('GET', '/api/me', { key })).body.user).toMatchObject({ reserved: 0, used: 0 });
  });

  it('HTML disfarçado de texto e ZIP fora da lista também não entram', async () => {
    expect((await app.upload(key, Buffer.from('<html><script>alert(1)</script></html>'), 'leia.txt')).body.error.details.kind).toBe('web');
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('fotos/a.jpg'), Buffer.alloc(100)]);
    const r = await app.upload(key, zip, 'fotos.zip');
    expect(r.body.error.message).toBe('O conteúdo de "fotos.zip" é arquivo zip e não é aceito neste servidor.');
  });

  it('foto.jpg que na verdade é PNG: aceita com a extensão corrigida', async () => {
    const r = await app.upload(key, await png(40, 30), 'foto.jpg');
    expect(r.body.file).toMatchObject({ name: 'foto.png', renamedFrom: 'foto.jpg', mime: 'image/png', width: 40, height: 30 });
  });

  it('SHA-256 informado que não bate: descarta', async () => {
    const r = await app.upload(key, Buffer.from('conteúdo'), 'a.txt', { sha256: 'a'.repeat(64) });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('checksum_mismatch');
  });

  it('foto de celular deitada (EXIF 6): miniatura girada e medidas certas', async () => {
    const photo = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#2a8' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const r = await app.upload(key, photo, 'IMG_0042.JPG');
    expect(r.body.file).toMatchObject({ width: 200, height: 300 });
    const t = await app.call('GET', r.body.file.thumbnailUrl);
    expect(await sharp(t.body).metadata()).toMatchObject({ width: 200, height: 300 });
  });
});

describe('arquivos, lixeira, links e limpeza', () => {
  let app;
  let key;
  let doc;
  beforeAll(async () => {
    app = await start();
    key = (await app.user('Duda', 10)).token;
    doc = (await app.upload(key, Buffer.from('%PDF-1.4\n% relatório de teste\n'.repeat(40)), 'Relatório anual.pdf')).body.file;
    await app.upload(key, await png(800, 400), 'grafico.png');
    await app.upload(key, Buffer.from('nome;valor\nA;1\n'), 'dados.csv');
  });
  afterAll(() => app.close());

  it('lista com busca, filtro por tipo e ordenação; renomear mantém a extensão real', async () => {
    const all = (await app.call('GET', '/api/files?sort=name', { key })).body;
    expect(all.items.map((f) => f.name)).toEqual(['dados.csv', 'grafico.png', 'Relatório anual.pdf']);
    expect(all.kinds).toEqual({ pdf: 1, image: 1, text: 1 });
    expect((await app.call('GET', '/api/files?q=relat', { key })).body.total).toBe(1);
    expect((await app.call('GET', '/api/files?kind=image', { key })).body.items.map((f) => f.name)).toEqual(['grafico.png']);
    expect((await app.call('GET', '/api/files?q=%25', { key })).body.total).toBe(0); // % é texto, não curinga
    const renamed = (await app.call('PATCH', `/api/files/${doc.id}`, { key, body: { name: 'Relatório 2026' } })).body;
    expect(renamed.name).toBe('Relatório 2026.pdf');
  });

  it('download do dono: endereço assinado de 10 minutos, com nome em UTF-8 e Range', async () => {
    const f = (await app.call('GET', `/api/files/${doc.id}`, { key })).body;
    expect(f.downloadUrl).toMatch(/^\/d\//);
    const r = await app.call('GET', f.downloadUrl);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-disposition')).toBe(`attachment; filename="Relatorio 2026.pdf"; filename*=UTF-8''Relat%C3%B3rio%202026.pdf`);
    expect(r.headers.get('content-security-policy')).toMatch(/^sandbox;/);
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    const part = await app.call('GET', f.downloadUrl, { headers: { Range: 'bytes=0-7' } });
    expect(part.status).toBe(206);
    expect(part.body.toString()).toBe('%PDF-1.4');
    expect((await app.call('GET', f.viewUrl)).headers.get('content-disposition')).toMatch(/^inline;/);
    // assinatura adulterada e prazo vencido
    expect((await app.call('GET', f.downloadUrl.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')))).status).toBe(403);
    app.clock.now = new Date(app.clock.now.getTime() + 11 * 60_000);
    const late = await app.call('GET', f.downloadUrl);
    expect(late.status).toBe(410);
    expect(late.body.toString()).toContain('Este link expirou.');
  });

  it('link compartilhado: limite de downloads, desativação e prazo', async () => {
    const bad = await app.call('POST', `/api/files/${doc.id}/links`, { key, body: { expiresInMinutes: 1, maxDownloads: 0 } });
    expect(Object.keys(bad.body.error.details)).toEqual(['expiresInMinutes', 'maxDownloads']);
    const link = (await app.call('POST', `/api/files/${doc.id}/links`, { key, body: { expiresInMinutes: 60, maxDownloads: 2 } })).body;
    expect(link).toMatchObject({ state: 'active', downloads: 0, maxDownloads: 2 });
    expect((await app.call('HEAD', link.url)).status).toBe(405); // prévia de mensageiro não gasta
    expect((await app.call('GET', link.url)).status).toBe(200);
    expect((await app.call('GET', link.url)).status).toBe(200);
    const third = await app.call('GET', link.url);
    expect(third.status).toBe(410);
    expect(third.body.toString()).toContain('atingiu o limite de downloads');
    const f = (await app.call('GET', `/api/files/${doc.id}`, { key })).body;
    expect(f.links[0]).toMatchObject({ state: 'used', downloads: 2 });
    expect(f.downloads).toBe(2);
    const other = (await app.call('POST', `/api/files/${doc.id}/links`, { key, body: { expiresInMinutes: 5 } })).body;
    await app.call('DELETE', `/api/links/${other.id}`, { key });
    expect((await app.call('GET', other.url)).body.toString()).toContain('desativado por quem compartilhou');
    const soon = (await app.call('POST', `/api/files/${doc.id}/links`, { key, body: { expiresInMinutes: 5 } })).body;
    app.clock.now = new Date(app.clock.now.getTime() + 6 * 60_000);
    expect((await app.call('GET', soon.url)).status).toBe(410);
  });

  it('lixeira: desativa os links, conta na cota, restaura e apaga de vez', async () => {
    const link = (await app.call('POST', `/api/files/${doc.id}/links`, { key, body: { expiresInMinutes: 60 } })).body;
    const trashed = (await app.call('DELETE', `/api/files/${doc.id}`, { key })).body;
    expect(trashed.purgeAt).toBe(new Date(Date.parse(trashed.deletedAt) + 7 * 86_400_000).toISOString());
    expect((await app.call('GET', link.url)).status).toBe(410);
    expect((await app.call('GET', '/api/files', { key })).body.total).toBe(2);
    expect((await app.call('GET', '/api/files?trash=true', { key })).body.items.map((f) => f.id)).toEqual([doc.id]);
    expect((await app.call('GET', '/api/me', { key })).body.user.trash).toBe(doc.size);
    await app.call('POST', `/api/files/${doc.id}/restore`, { key });
    expect((await app.call('GET', '/api/files', { key })).body.total).toBe(3);
    expect((await app.call('DELETE', `/api/files/${doc.id}/permanent`, { key })).body.error.code).toBe('not_in_trash');
    await app.call('DELETE', `/api/files/${doc.id}`, { key });
    expect((await app.call('DELETE', `/api/files/${doc.id}/permanent`, { key })).status).toBe(204);
    expect(readdirSync(join(app.dir, 'files'), { recursive: true }).some((f) => String(f).endsWith(doc.id))).toBe(false); // saiu do disco
    expect((await app.call('GET', '/api/me', { key })).body.user).toMatchObject({ files: 2, trash: 0 });
  });

  it('limpeza: envio abandonado, lixeira vencida e sobras no disco', async () => {
    const stale = (await app.call('POST', '/api/uploads', { key, body: { name: 'parado.bin', size: 5000 } })).body;
    await app.chunk(key, stale.id, Buffer.alloc(1000, 1), 0);
    const img = (await app.call('GET', '/api/files?kind=image', { key })).body.items[0];
    await app.call('DELETE', `/api/files/${img.id}`, { key });
    writeFileSync(join(app.dir, 'uploads', 'sobra.part'), 'x');
    writeFileSync(join(app.dir, 'thumbs', 'aaaaaaaaaaaaaaaa.webp'), 'x');
    expect(await app.storage.cleanup()).toMatchObject({ uploads: 0, trash: 0, orphans: 2 }); // cedo demais para o resto
    app.clock.now = new Date(app.clock.now.getTime() + 8 * 86_400_000);
    const r = (await app.call('POST', '/api/admin/cleanup', { key: ADMIN })).body;
    expect(r).toMatchObject({ uploads: 1, trash: 1, orphans: 0 });
    expect(r.freed).toBe(img.size);
    expect(readdirSync(join(app.dir, 'uploads'))).toEqual([]);
    expect(readdirSync(join(app.dir, 'thumbs'))).toEqual([]);
    expect((await app.call('GET', `/api/uploads/${stale.id}`, { key })).status).toBe(404);
    const o = (await app.call('GET', '/api/admin/overview', { key: ADMIN })).body;
    expect(o).toMatchObject({ files: 1, uploads: 0, byKind: [{ kind: 'text', files: 1 }] });
  });

  it('administração: muda cota, desativa e troca token', async () => {
    const users = (await app.call('GET', '/api/admin/users', { key: ADMIN })).body.items;
    const duda = users.find((u) => u.name === 'Duda');
    expect((await app.call('PATCH', `/api/admin/users/${duda.id}`, { key: ADMIN, body: { quotaMb: 50 } })).body.quota).toBe(50 * 1024 * 1024);
    await app.call('PATCH', `/api/admin/users/${duda.id}`, { key: ADMIN, body: { active: false } });
    expect((await app.call('GET', '/api/files', { key })).body.error.code).toBe('user_disabled');
    await app.call('PATCH', `/api/admin/users/${duda.id}`, { key: ADMIN, body: { active: true } });
    const rotated = (await app.call('POST', `/api/admin/users/${duda.id}/token`, { key: ADMIN })).body;
    expect((await app.call('GET', '/api/files', { key })).status).toBe(401);
    expect((await app.call('GET', '/api/files', { key: rotated.token })).body.total).toBe(1);
  });
});
