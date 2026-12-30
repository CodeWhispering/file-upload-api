// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnTestServer } from './helpers/spawn-server.js';

const KEY = 'chave-do-administrador-123';
const nodeFetch = globalThis.fetch;
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
let server;

async function waitFor(check, { timeout = 3000, message = 'condição' } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      const value = check();
      if (value) return value;
    } catch {
      // ainda não
    }
    if (Date.now() - start > timeout) throw new Error(`tempo esgotado esperando ${message}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}
function text(s, root) {
  const el = typeof s === 'string' ? $(s, root) : s;
  if (!el) return undefined;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const out = [];
  while (walker.nextNode()) out.push(walker.currentNode.nodeValue);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
const submit = (form) => form.dispatchEvent(new Event('submit', { cancelable: true }));
const ready = () => waitFor(() => document.body.dataset.state === 'ready', { message: 'página pronta' });
const toastText = () => waitFor(() => !$('#toast').hidden && $('#toast').textContent, { message: 'aviso' });
const row = (name) => $$('#users tbody tr').find((r) => text('td b', r) === name);

beforeAll(async () => {
  server = await spawnTestServer(path.resolve(__dirname, 'helpers/test-server.mjs'), { TEST_ADMIN_KEY: KEY });
  globalThis.fetch = (p, init) => nodeFetch(server.base + p, init);
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  window.confirm = vi.fn(() => true);
  document.documentElement.innerHTML = readFileSync(path.resolve(__dirname, '../index.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  await import('../src/main.js');
});
afterAll(() => server?.stop());

describe('administração', () => {
  it('a chave de administrador abre usuários e espaço', async () => {
    const dialog = await waitFor(() => $('#key-dialog[open]'), { message: 'diálogo da chave' });
    $('#key-input').value = KEY;
    submit($('form', dialog));
    await ready();
    expect($$('.nav a').map((a) => a.textContent)).toEqual(['Usuários e espaço']);
    expect(text('#account')).toBe('Administrador Sair');
    expect($$('.overview .kpi b').map((b) => b.textContent).slice(0, 1)).toEqual(['3']);
    expect($$('#by-kind li').map((li) => text('span', li))).toEqual(['Imagem', 'PDF', 'Texto']);
    expect(text('td.usage small', row('Ana Ribeiro'))).toMatch(/^[\d,]+ KB de 2 MB$/);
  });

  it('cria usuário (erros por campo) e mostra o token uma vez', async () => {
    const form = $('#new-user');
    form.elements.namedItem('name').value = 'E';
    submit(form);
    await waitFor(() => text('[data-error="name"]', form), { message: 'erro' });
    expect(text('[data-error="name"]', form)).toBe('Nome de 2 a 60 caracteres.');
    form.elements.namedItem('name').value = 'Estúdio Lumen';
    form.elements.namedItem('quotaMb').value = '500';
    submit(form);
    await waitFor(() => $('#dialog[open] #new-token'), { message: 'token' });
    const token = text('#new-token');
    expect(token).toMatch(/^bau_[\w-]{32}$/);
    expect(text('td.nowrap .mono', row('Estúdio Lumen'))).toBe(`…${token.slice(-4)}`);
    expect(text('td.usage small', row('Estúdio Lumen'))).toBe('0 B de 500 MB');
  });

  it('muda a cota, desativa e troca o token', async () => {
    $('#dialog').close();
    const quota = $('.quota-input', row('Estúdio Lumen'));
    quota.value = '750';
    quota.dispatchEvent(new Event('change'));
    expect(await toastText()).toBe('Cota de Estúdio Lumen: 750 MB.');
    await waitFor(() => text('td.usage small', row('Estúdio Lumen')) === '0 B de 750 MB', { message: 'cota nova' });
    const sw = $('input[role="switch"]', row('Estúdio Lumen'));
    sw.checked = false;
    sw.dispatchEvent(new Event('change'));
    await waitFor(() => row('Estúdio Lumen')?.classList.contains('is-off'), { message: 'desativado' });
    const before = text('td.nowrap .mono', row('Estúdio Lumen'));
    $$('button', row('Estúdio Lumen')).find((b) => b.textContent === 'trocar').click();
    await waitFor(() => $('#dialog[open] #new-token') && text('td.nowrap .mono', row('Estúdio Lumen')) !== before, { message: 'token novo' });
    expect(text('#dialog h2')).toBe('Token novo');
  });

  it('limpeza manual', async () => {
    $('#dialog').close();
    $('#toast').hidden = true;
    $('#cleanup').click();
    expect(await toastText()).toBe('Limpeza: 0 envio(s) abandonado(s), 0 arquivo(s) da lixeira (0 B), 0 sobra(s) no disco.');
  });
});
