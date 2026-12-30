/**
 * Fila de envios no navegador: parte o arquivo em pedaços do tamanho que o servidor pede, manda
 * cada um com o offset (e o SHA-256 da parte), mostra progresso, velocidade e tempo restante,
 * pausa, retoma e tenta de novo quando a rede falha. Se a página fechar no meio, o mesmo arquivo
 * escolhido de novo continua de onde parou.
 */
import { ApiError, request } from './lib/api.js';

const STORE = 'bau:envios';
const CONCURRENCY = 2;
const transfers = [];
const listeners = new Set();
let keyProvider = () => '';

export const onTransfersChange = (fn) => listeners.add(fn);
export const setKeyProvider = (fn) => (keyProvider = fn);
export const getTransfers = () => transfers;
const emit = () => listeners.forEach((fn) => fn(transfers));

// ------------------------------------------------------------------ envios lembrados (retomar)
const fileKey = (f) => `${f.name}|${f.size}|${f.lastModified}`;
function remembered() {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? '{}');
  } catch {
    return {};
  }
}
function remember(file, id) {
  const all = remembered();
  if (id) all[fileKey(file)] = id;
  else delete all[fileKey(file)];
  try {
    localStorage.setItem(STORE, JSON.stringify(all));
  } catch {
    // sem armazenamento: só não retoma depois de recarregar
  }
}

/** Arquivos escolhidos ou soltos. `resumeId` liga a um envio interrompido listado pelo servidor. */
export function addFiles(files, { resumeId = null, onDone } = {}) {
  for (const file of files) {
    const t = { file, name: file.name, size: file.size, sent: 0, id: resumeId ?? remembered()[fileKey(file)] ?? null, state: 'queued', error: null, speed: 0, eta: null, result: null, xhr: null, samples: [], onDone };
    transfers.unshift(t);
  }
  emit();
  pump();
}

function pump() {
  const running = transfers.filter((t) => t.state === 'sending').length;
  for (const t of transfers.filter((x) => x.state === 'queued').slice(0, Math.max(0, CONCURRENCY - running)).reverse()) send(t);
}

export function pause(t) {
  if (t.state !== 'sending' && t.state !== 'queued') return;
  t.state = 'paused';
  t.xhr?.abort();
  emit();
  pump();
}
export function resume(t) {
  if (t.state !== 'paused' && t.state !== 'error') return;
  t.state = 'queued';
  t.error = null;
  emit();
  pump();
}
export async function cancel(t) {
  const was = t.state;
  t.state = 'cancelled';
  t.xhr?.abort();
  remember(t.file, null);
  if (t.id && was !== 'done') {
    try {
      await request(`/api/uploads/${t.id}`, { method: 'DELETE' });
    } catch {
      // já não existia
    }
  }
  transfers.splice(transfers.indexOf(t), 1);
  emit();
  pump();
}
export function clearFinished() {
  for (const t of [...transfers]) if (t.state === 'done' || t.state === 'rejected') transfers.splice(transfers.indexOf(t), 1);
  emit();
}

// ------------------------------------------------------------------ envio
async function send(t) {
  t.state = 'sending';
  emit();
  try {
    if (t.id) {
      try {
        const s = (await request(`/api/uploads/${t.id}`)).data;
        if (s.size !== t.size) throw new ApiError(404, 'upload_not_found', '');
        t.sent = s.received;
        t.chunkSize = s.chunkSize;
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
        t.id = null; // expirou ou foi limpo: começa de novo
      }
    }
    if (!t.id) {
      const u = (await request('/api/uploads', { method: 'POST', body: { name: t.name, size: t.size } })).data;
      t.id = u.id;
      t.chunkSize = u.chunkSize;
      t.sent = 0;
      remember(t.file, t.id);
    }
    let failures = 0;
    while (t.state === 'sending') {
      const end = Math.min(t.size, t.sent + t.chunkSize);
      try {
        const r = await sendChunk(t, t.file.slice(t.sent, end), t.sent);
        failures = 0;
        if (r.status === 'complete') {
          t.sent = t.size;
          t.state = 'done';
          t.result = r.file;
          remember(t.file, null);
          emit();
          t.onDone?.(r.file);
          break;
        }
        t.sent = r.upload.received;
        emit();
      } catch (error) {
        if (t.state !== 'sending') break; // pausado ou cancelado no meio da parte
        if (error instanceof ApiError && error.code === 'offset_mismatch') {
          t.sent = error.details.received; // o servidor diz onde continuar
          continue;
        }
        if (error instanceof ApiError && [400, 460].includes(error.status) && error.details?.received !== undefined && failures < 3) {
          failures += 1; // parte cortada ou corrompida: manda de novo
          continue;
        }
        if (error instanceof ApiError && error.status === 0 && failures < 5) {
          failures += 1;
          await new Promise((r) => setTimeout(r, 500 * 2 ** failures)); // rede instável: espera e tenta
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    if (t.state === 'sending') {
      const final = error instanceof ApiError && ['type_not_allowed', 'quota_exceeded', 'validation_failed', 'checksum_mismatch'].includes(error.code);
      t.state = final ? 'rejected' : 'error';
      t.error = error instanceof ApiError ? (error.code === 'validation_failed' ? Object.values(error.details ?? {}).join(' ') || error.message : error.message) : 'Falha inesperada no envio.';
      if (final) remember(t.file, null);
    }
  }
  t.xhr = null;
  emit();
  pump();
}

/** Uma parte via XHR (o fetch não informa o progresso do upload). */
async function sendChunk(t, blob, offset) {
  const headers = { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) };
  const key = keyProvider();
  if (key) headers['X-Api-Key'] = key;
  if (globalThis.crypto?.subtle && blob.arrayBuffer) {
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    headers['Upload-Checksum'] = `sha256 ${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    t.xhr = xhr;
    xhr.open('PATCH', `/api/uploads/${t.id}`);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      track(t, offset + e.loaded);
      emit();
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // resposta sem corpo
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError(xhr.status, data?.error?.code ?? 'error', data?.error?.message ?? `Erro ${xhr.status}.`, data?.error?.details));
    };
    xhr.onerror = () => reject(new ApiError(0, 'network', 'Sem conexão. Tentando de novo…'));
    xhr.onabort = () => reject(new ApiError(0, 'aborted', 'Envio pausado.'));
    xhr.send(blob);
  });
}

/** Velocidade média dos últimos ~5 segundos e tempo restante. */
function track(t, bytes) {
  const now = performance.now();
  t.samples.push([now, bytes]);
  while (t.samples.length > 2 && now - t.samples[0][0] > 5000) t.samples.shift();
  const [t0, b0] = t.samples[0];
  const dt = (now - t0) / 1000;
  t.speed = dt > 0.3 ? (bytes - b0) / dt : t.speed;
  t.eta = t.speed > 0 ? (t.size - bytes) / t.speed : null;
  t.progressBytes = bytes;
}
