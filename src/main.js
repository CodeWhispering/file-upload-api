import '@fontsource/rubik/400.css';
import '@fontsource/rubik/500.css';
import '@fontsource/rubik/700.css';
import '@fontsource/space-mono/400.css';
import '@fontsource/space-mono/700.css';
import './style.css';

import { showAdmin } from './admin.js';
import { showFiles, showTrash } from './files.js';
import { currentKey, forgetKey, get, onKeyNeeded } from './lib/api.js';
import { $, $$, fail, fill, h } from './lib/dom.js';
import { formatBytes } from '../server/shared/filetype.js';
import { cancel, clearFinished, getTransfers, onTransfersChange, pause, resume, setKeyProvider } from './uploader.js';

export const session = { role: null, user: null, limits: null };

// Chave em diálogo próprio (o mesmo padrão dos projetos #33 a #38): token do usuário ou do administrador.
onKeyNeeded(
  (reason) =>
    new Promise((resolve) => {
      const d = $('#key-dialog');
      const input = h('input', { type: 'password', id: 'key-input', autocomplete: 'off', 'aria-label': 'Token', placeholder: 'bau_…' });
      let answer = null;
      const form = h(
        'form',
        { class: 'form' },
        h('h2', {}, 'Entrar no Baú'),
        h('p', { class: 'muted' }, 'Cole o seu token (começa com bau_) ou a chave de administrador. Ela fica só nesta aba.'),
        input,
        h('p', { class: 'error', role: 'alert' }, reason),
        h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => d.close() }, 'Cancelar'), h('button', { type: 'submit', class: 'btn' }, 'Entrar')),
      );
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        answer = input.value.trim() || null;
        d.close();
      });
      fill(d, h('div', { class: 'dialog__body' }, form));
      d.addEventListener('close', () => resolve(answer), { once: true });
      d.showModal();
      input.focus();
    }),
);
setKeyProvider(currentKey);

/** Atualiza a barra de cota do topo (depois de enviar, apagar ou restaurar). */
export async function refreshAccount() {
  if (session.role !== 'user') return;
  const me = await get('/api/me');
  session.user = me.user;
  drawAccount();
}

function drawAccount() {
  const box = $('#account');
  if (session.role === 'admin') {
    fill(box, h('span', { class: 'who' }, 'Administrador'), h('button', { type: 'button', class: 'btn btn--small btn--on-dark', onclick: logout }, 'Sair'));
    return;
  }
  const u = session.user;
  const used = u.used + u.reserved;
  const pct = Math.min(100, (used / u.quota) * 100);
  fill(
    box,
    h(
      'div',
      { class: 'quota', id: 'quota', title: `${formatBytes(u.used)} em arquivos (${formatBytes(u.trash)} na lixeira) + ${formatBytes(u.reserved)} reservados para envios em andamento` },
      h('span', { class: 'quota__text' }, h('b', {}, u.name), ` · ${formatBytes(used)} de ${formatBytes(u.quota)}`),
      h('span', { class: `quota__bar${pct > 90 ? ' is-full' : ''}`, role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(u.quota), 'aria-valuenow': String(used), 'aria-label': 'Espaço usado' }, h('span', { style: { width: `${pct}%` } })),
    ),
    h('button', { type: 'button', class: 'btn btn--small btn--on-dark', onclick: logout }, 'Sair'),
  );
}

function logout() {
  forgetKey();
  location.hash = '';
  location.reload();
}

// ------------------------------------------------------------------ bandeja de envios
const STATES = { queued: 'Na fila', sending: 'Enviando', paused: 'Pausado', done: 'Pronto', error: 'Falhou', rejected: 'Recusado' };
function duration(s) {
  if (s === null || !Number.isFinite(s)) return '';
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
}
function drawTray(transfers) {
  const tray = $('#tray');
  tray.hidden = !transfers.length;
  if (!transfers.length) return;
  const active = transfers.filter((t) => ['queued', 'sending', 'paused'].includes(t.state));
  const total = active.reduce((s, t) => s + t.size, 0);
  const sent = active.reduce((s, t) => s + Math.max(t.sent, t.state === 'sending' ? (t.progressBytes ?? 0) : 0), 0);
  fill(
    tray,
    h('header', { class: 'tray__head' }, h('b', {}, active.length ? `Enviando ${active.length} arquivo(s) · ${Math.floor((sent / Math.max(1, total)) * 100)}%` : 'Envios'), transfers.some((t) => t.state === 'done' || t.state === 'rejected') ? h('button', { type: 'button', class: 'link', onclick: clearFinished }, 'limpar concluídos') : ''),
    h(
      'ul',
      { class: 'transfers', id: 'transfers' },
      transfers.map((t) => {
        const bytes = t.state === 'sending' ? Math.max(t.sent, t.progressBytes ?? 0) : t.sent;
        const pct = t.size ? (bytes / t.size) * 100 : 100;
        const detail =
          t.state === 'sending' && t.speed
            ? `${formatBytes(bytes)} de ${formatBytes(t.size)} · ${formatBytes(Math.round(t.speed))}/s · falta ~${duration(t.eta)}`
            : t.state === 'done'
              ? `${formatBytes(t.size)} · ${t.result?.renamedFrom ? `salvo como ${t.result.name}` : t.result?.typeLabel}`
              : t.error ?? `${formatBytes(bytes)} de ${formatBytes(t.size)}`;
        return h(
          'li',
          { class: `transfer transfer--${t.state}` },
          h('div', { class: 'transfer__top' }, h('span', { class: 'transfer__name', title: t.name }, t.name), h('span', { class: 'transfer__state' }, STATES[t.state])),
          h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(pct)), 'aria-label': `Progresso de ${t.name}` }, h('span', { style: { width: `${pct}%` } })),
          h(
            'div',
            { class: 'transfer__bottom' },
            h('span', { class: 'transfer__detail' }, detail),
            t.state === 'sending' || t.state === 'queued' ? h('button', { type: 'button', class: 'link', onclick: () => pause(t) }, 'pausar') : '',
            t.state === 'paused' || t.state === 'error' ? h('button', { type: 'button', class: 'link', onclick: () => resume(t) }, t.state === 'error' ? 'tentar de novo' : 'continuar') : '',
            t.state !== 'done' && t.state !== 'rejected' ? h('button', { type: 'button', class: 'link link--danger', onclick: () => cancel(t).catch(fail) }, 'cancelar') : '',
          ),
        );
      }),
    ),
  );
}
let pendingDraw = false;
onTransfersChange((list) => {
  if (pendingDraw) return;
  pendingDraw = true;
  requestAnimationFrame(() => {
    pendingDraw = false;
    drawTray(list);
  });
});

// ------------------------------------------------------------------ rotas
const USER_PAGES = { arquivos: showFiles, lixeira: showTrash };
const ADMIN_PAGES = { usuarios: showAdmin };
let seq = 0;
async function route() {
  const mine = ++seq;
  const pages = session.role === 'admin' ? ADMIN_PAGES : USER_PAGES;
  const fallback = session.role === 'admin' ? 'usuarios' : 'arquivos';
  const page = Object.hasOwn(pages, location.hash.slice(1)) ? location.hash.slice(1) : fallback;
  for (const a of $$('.nav a')) a.setAttribute('aria-current', a.getAttribute('href') === `#${page}` ? 'page' : 'false');
  document.body.dataset.state = 'loading';
  try {
    await pages[page]($('#main'));
  } catch (error) {
    if (mine === seq) fail(error);
  }
  if (mine === seq) document.body.dataset.state = 'ready';
}

async function start() {
  try {
    const me = await get('/api/me');
    Object.assign(session, me);
  } catch (error) {
    fill($('#main'), h('section', { class: 'card empty' }, h('h2', {}, 'Entre para ver seus arquivos'), h('p', { class: 'muted' }, 'O Baú precisa do seu token. Peça um ao administrador.'), h('button', { type: 'button', class: 'btn', onclick: () => location.reload() }, 'Entrar')));
    document.body.dataset.state = 'ready';
    return fail(error);
  }
  fill($('#nav'), session.role === 'admin' ? h('a', { href: '#usuarios' }, 'Usuários e espaço') : [h('a', { href: '#arquivos' }, 'Arquivos'), h('a', { href: '#lixeira' }, 'Lixeira')]);
  drawAccount();
  window.addEventListener('hashchange', route);
  window.addEventListener('beforeunload', (e) => {
    if (getTransfers().some((t) => t.state === 'sending')) e.preventDefault(); // avisa antes de fechar no meio
  });
  return route();
}
start();
