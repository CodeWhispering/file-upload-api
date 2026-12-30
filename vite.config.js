import { defineConfig } from 'vite';

// Em desenvolvimento e no preview, a API (porta 3018) responde /api e os endereços assinados
// (/s/ link compartilhado, /d/ e /v/ download do dono, /t/ miniatura).
const target = { target: 'http://127.0.0.1:3018', changeOrigin: false };
const proxy = { '/api': target, '^/[sdvt]/[a-z2-9]{16}/': target };

export default defineConfig({ server: { proxy }, preview: { proxy } });
