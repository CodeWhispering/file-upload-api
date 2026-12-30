/**
 * Inicia o Baú. Variáveis (veja .env.example): PORT, HOST, STORAGE_DIR, ADMIN_KEY, SECRET,
 * MAX_FILE_MB, CHUNK_MB, ALLOWED_KINDS, UPLOAD_TTL_HOURS, TRASH_DAYS, CLEANUP_MINUTES,
 * CORS_ORIGINS, RATE_LIMIT, TRUST_PROXY.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// O módulo node:sqlite ainda é marcado como experimental no Node 22: esconde só esse aviso.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...args) => (String(warning).includes('SQLite') ? undefined : emitWarning.call(process, warning, ...args));

const { loadEnvFile } = await import('./http.js');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
await loadEnvFile(resolve(root, '.env'));

const { createStorage } = await import('./storage.js');
const { createUploadServer } = await import('./app.js');
const { makeThumbnail, thumbnailsAvailable } = await import('./thumbnail.js');
const { KINDS, ALWAYS_BLOCKED } = await import('./shared/filetype.js');

const env = process.env;
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const int = (name, fallback, min, max) => {
  const v = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
  if (!Number.isInteger(v) || v < min || v > max) fail(`${name} deve ser um número inteiro de ${min} a ${max}.`);
  return v;
};
const adminKey = (env.ADMIN_KEY ?? '').trim();
if (adminKey && adminKey.length < 16) fail('ADMIN_KEY precisa ter pelo menos 16 caracteres. Gere uma com: node -e "console.log(crypto.randomBytes(24).toString(\'base64url\'))"');
const dir = resolve(root, env.STORAGE_DIR || 'data');
const kinds = (env.ALLOWED_KINDS || 'image,pdf,document,spreadsheet,presentation,archive,audio,video,text').split(',').map((s) => s.trim()).filter(Boolean);
for (const k of kinds) if (!Object.hasOwn(KINDS, k) || ALWAYS_BLOCKED.includes(k) || k === 'unknown') fail(`ALLOWED_KINDS: "${k}" não é um tipo aceitável. Use: ${Object.keys(KINDS).filter((x) => !ALWAYS_BLOCKED.includes(x) && x !== 'unknown').join(', ')}.`);

// O segredo assina os links. Sem SECRET, é criado uma vez em data/secret.key (estável entre reinícios).
let secret = (env.SECRET ?? '').trim();
if (!secret) {
  const file = resolve(dir, 'secret.key');
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  secret = readFileSync(file, 'utf8').trim();
} else if (secret.length < 32) fail('SECRET precisa ter pelo menos 32 caracteres.');

const MB = 1024 * 1024;
const storage = await createStorage({
  dir,
  secret,
  chunkSize: int('CHUNK_MB', 5, 1, 100) * MB,
  maxFileSize: int('MAX_FILE_MB', 512, 1, 102_400) * MB,
  allowedKinds: kinds,
  uploadTtlHours: int('UPLOAD_TTL_HOURS', 24, 1, 720),
  trashDays: int('TRASH_DAYS', 7, 1, 365),
  thumbnail: makeThumbnail,
});
const dist = resolve(root, 'dist');
const server = createUploadServer({
  storage,
  adminKey,
  thumbnails: thumbnailsAvailable(),
  staticDir: env.SERVE_STATIC !== 'false' && existsSync(dist) ? dist : null,
  corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  trustProxy: env.TRUST_PROXY === 'true',
  rateLimit: { limit: int('RATE_LIMIT', 600, 10, 100_000), windowMs: 60_000 },
});

// Limpeza automática: ao iniciar e a cada CLEANUP_MINUTES.
const every = int('CLEANUP_MINUTES', 30, 1, 1440);
async function clean() {
  try {
    const r = await storage.cleanup();
    if (r.uploads || r.trash || r.orphans) console.log(`Limpeza: ${r.uploads} envio(s) abandonado(s), ${r.trash} arquivo(s) da lixeira, ${r.orphans} sobra(s) no disco.`);
  } catch (error) {
    console.error('Falha na limpeza:', error);
  }
}
await clean();
const timer = setInterval(clean, every * 60_000);
timer.unref();

const port = int('PORT', 3018, 1, 65_535);
const host = env.HOST || '127.0.0.1';
// exposto na rede sem chave, não sobe: avisar no console não basta
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !adminKey) fail('HOST não é local: defina ADMIN_KEY (16+ caracteres). Sem ela, qualquer um na rede cria usuários e muda cotas.');
server.listen(port, host, () => {
  console.log(`Baú em http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  if (!adminKey) console.log('ADMIN_KEY não definida: qualquer um na rede cria usuários e muda cotas. Defina antes de expor o servidor.');
  if (!thumbnailsAvailable()) console.log('sharp não encontrado: os arquivos funcionam, mas sem miniaturas.');
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () =>
    server.close(() => {
      storage.close();
      process.exit(0);
    }),
  );
}
