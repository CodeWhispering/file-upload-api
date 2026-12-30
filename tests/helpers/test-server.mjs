/**
 * Sobe o Baú real (pasta temporária, banco em memória) para os testes de interface. Processo
 * separado porque o jsdom não carrega node:sqlite nem o sharp. Imprime PORT= e o TOKEN= da Ana
 * (cota de 2 MB, partes de 32 KB) com três arquivos: um PNG com miniatura, um PDF e um CSV.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.emitWarning = () => {};
const { default: sharp } = await import('sharp');
const { createStorage } = await import('../../server/storage.js');
const { createUploadServer } = await import('../../server/app.js');
const { makeThumbnail } = await import('../../server/thumbnail.js');

// relógio controlado pelos testes, mas ancorado no horário real: o navegador (jsdom) usa Date.now()
const clock = { now: new Date() };
const storage = await createStorage({ dir: mkdtempSync(join(tmpdir(), 'bau-ui-')), database: ':memory:', secret: 'segredo-de-teste-com-mais-de-32-caracteres', now: () => clock.now, chunkSize: 32 * 1024, maxFileSize: 1024 * 1024, thumbnail: makeThumbnail });
const { user, token } = storage.createUser({ name: 'Ana Ribeiro', quotaMb: 2 });
const ana = storage.authenticate(token);
async function put(name, data) {
  const u = await storage.createUpload(ana, { name, size: data.length });
  let r;
  for (let off = 0; off < data.length; off += u.chunkSize) {
    const part = data.subarray(off, off + u.chunkSize);
    const { Readable } = await import('node:stream');
    r = await storage.writeChunk(ana, u.id, { offset: off, length: part.length, body: Readable.from([part]) });
  }
  clock.now = new Date(clock.now.getTime() + 60_000);
  return r.file;
}
await put('vista.png', await sharp({ create: { width: 640, height: 360, channels: 3, background: '#2846e0' } }).png().toBuffer());
await put('Contrato assinado.pdf', Buffer.from('%PDF-1.4\n% contrato\n'.repeat(50)));
await put('clientes.csv', Buffer.from('nome;cidade\nJoão;Piracicaba\n'));
void user;

// O XHR do jsdom segue CORS (a página de teste fica em http://localhost:3000): libera essa origem.
const server = createUploadServer({ storage, adminKey: process.env.TEST_ADMIN_KEY ?? '', corsOrigins: ['http://localhost:3000'], now: () => clock.now, rateLimit: { limit: 100_000, windowMs: 60_000 } });
server.listen(0, '127.0.0.1', () => console.log(`TOKEN=${token}\nPORT=${server.address().port}`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
