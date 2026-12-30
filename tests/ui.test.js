// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnTestServer } from './helpers/spawn-server.js';

const nodeFetch = globalThis.fetch;
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
let server;
let token;

async function waitFor(check, { timeout = 4000, message = 'condição' } = {}) {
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
function go(hash) {
  const changed = new Promise((r) => window.addEventListener('hashchange', r, { once: true }));
  location.hash = hash;
  return changed.then(() => new Promise((r) => setTimeout(r, 0))).then(ready);
}
const button = (label, root = document) => $$('button', root).find((b) => b.textContent.trim() === label);
const names = () => $$('#files .file__name').map((n) => n.textContent);
const toastText = () => waitFor(() => !$('#toast').hidden && $('#toast').textContent, { message: 'aviso' });
const hideToast = () => ($('#toast').hidden = true);
/** Simula escolher arquivos no seletor. */
function choose(input, files) {
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new Event('change'));
}

beforeAll(async () => {
  server = await spawnTestServer(path.resolve(__dirname, 'helpers/test-server.mjs'));
  token = /TOKEN=(\S+)/.exec(server.output)[1];
  // fetch e XHR com caminhos relativos vão para o servidor de teste
  globalThis.fetch = (p, init) => nodeFetch(server.base + p, init);
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function patched(method, url, ...rest) {
    return open.call(this, method, url.startsWith('/') ? server.base + url : url, ...rest);
  };
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  window.confirm = vi.fn(() => true);
  document.documentElement.innerHTML = readFileSync(path.resolve(__dirname, '../index.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  await import('../src/main.js');
});
afterAll(() => server?.stop());

describe('arquivos', () => {
  it('pede o token e mostra os arquivos e a cota', async () => {
    const dialog = await waitFor(() => $('#key-dialog[open]'), { message: 'diálogo do token' });
    $('#key-input').value = token;
    submit($('form', dialog));
    await ready();
    await waitFor(() => names().length === 3, { message: 'arquivos' });
    expect(names()).toEqual(['clientes.csv', 'Contrato assinado.pdf', 'vista.png']);
    expect(text('.quota__text')).toMatch(/^Ana Ribeiro · [\d,]+ KB de 2 MB$/);
    expect($('#files .file img').getAttribute('src')).toMatch(/^\/t\//);
    expect(text('#files .type-icon')).toBe('CSV');
    expect(text('#drop-hint')).toBe('Até 1 MB por arquivo, enviado em partes de 32 KB: se a conexão cair, continua de onde parou.');
  });

  it('filtra por tipo e busca pelo nome', async () => {
    expect($$('#kinds .chip').map((c) => text(c))).toEqual(['Todos 3', 'Imagens 1', 'PDF 1', 'Texto 1']);
    $('#kinds [data-kind="image"]').click();
    await waitFor(() => names().join() === 'vista.png', { message: 'filtro' });
    $('#kinds .chip').click();
    await waitFor(() => names().length === 3, { message: 'todos' });
    const search = $('#search');
    search.value = 'contr';
    search.dispatchEvent(new Event('input'));
    await waitFor(() => names().join() === 'Contrato assinado.pdf', { message: 'busca' });
    search.value = '';
    search.dispatchEvent(new Event('input'));
    await waitFor(() => names().length === 3, { message: 'sem busca' });
  });

  it('envia em partes e mostra no fim; o executável disfarçado é recusado', { timeout: 15_000 }, async () => {
    const notes = new File([new Uint8Array(70 * 1024).fill(0x61)], 'notas.txt', { type: 'text/plain', lastModified: 1 });
    const fake = new File([new Uint8Array([0x4d, 0x5a, ...new Array(500).fill(0x90)])], 'boleto.pdf', { lastModified: 2 });
    choose($('#drop input[type="file"]'), [notes, fake]);
    await waitFor(() => !$('#tray').hidden, { message: 'bandeja' });
    await waitFor(() => $$('.transfer--done').length === 1 && $$('.transfer--rejected').length === 1, { timeout: 12_000, message: `envios terminarem (${text('#tray')})` });
    expect(text('.transfer--done .transfer__detail')).toBe('70 KB · Texto');
    expect(text('.transfer--rejected .transfer__detail')).toBe('O conteúdo de "boleto.pdf" é programa do windows e não é aceito por segurança.');
    await waitFor(() => names().includes('notas.txt'), { message: 'lista atualizada' });
    await waitFor(() => /^Ana Ribeiro · [\d,]+ KB de 2 MB$/.test(text('.quota__text')) && !text('.quota__text').startsWith('Ana Ribeiro · 2'), { message: 'cota' });
    button('limpar concluídos').click();
    await waitFor(() => $('#tray').hidden, { message: 'bandeja vazia' });
  });

  it('detalhe: medidas, link temporário copiado e desativado, renomear', async () => {
    $$('#files .file__open').find((b) => text('.file__name', b) === 'vista.png').click();
    await waitFor(() => $('#dialog[open] .detail'), { message: 'detalhe' });
    expect(text('.detail .muted')).toMatch(/^Imagem PNG · [\d,]+ (B|KB) · 640 × 360 px$/);
    expect($('.detail a.btn').getAttribute('href')).toMatch(/^\/d\//);
    const form = $('#link-form');
    form.elements.namedItem('max').value = '3';
    hideToast();
    submit(form);
    expect(await toastText()).toBe('Link criado e copiado.');
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(expect.stringMatching(/^http:\/\/localhost(:\d+)?\/s\/[a-z2-9]{16}\/\d{10}\/[\w-]{27}$/));
    await waitFor(() => $('#links .link-item'), { message: 'link na lista' });
    expect(text('#links .link-item')).toMatch(/^Ativo 0 de 3 download\(s\) · expira em \d dias copiar desativar$/); // 7 dias no relógio do servidor de teste
    button('desativar').click();
    await waitFor(() => text('#links .state') === 'Desativado', { message: 'desativado' });
    $('#rename').value = 'Vista do escritório';
    hideToast();
    submit($('.rename'));
    expect(await toastText()).toBe('Agora se chama Vista do escritório.png.');
    await waitFor(() => text('#detail-name') === 'Vista do escritório.png', { message: 'nome novo' });
  });

  it('envio interrompido aparece e continua de onde parou com o mesmo arquivo', { timeout: 15_000 }, async () => {
    // outro aparelho (ou a página fechada) mandou só a primeira parte
    const data = new Uint8Array(40 * 1024).fill(0x62);
    const api = (p, init) => nodeFetch(server.base + p, { ...init, headers: { 'X-Api-Key': token, ...init?.headers } });
    const u = await (await api('/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'relatorio.txt', size: data.length }) })).json();
    await api(`/api/uploads/${u.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': '0' }, body: data.subarray(0, 32 * 1024) });
    $('#dialog').close();
    await go('#lixeira');
    await go('#arquivos');
    await waitFor(() => $('.interrupted li'), { message: 'envio interrompido' });
    expect(text('.interrupted__name')).toMatch(/^relatorio\.txt 32 KB de 40 KB · descartado .+$/); // prazo relativo ao relógio do servidor de teste
    const input = $('.interrupted input[type="file"]');
    choose(input, [new File([new Uint8Array(10)], 'outro.txt')]);
    expect(await toastText()).toBe('Esse não é o mesmo arquivo: "relatorio.txt" tem 40 KB.');
    choose(input, [new File([data], 'relatorio.txt', { lastModified: 3 })]);
    await waitFor(() => $('.transfer--done'), { timeout: 8000, message: 'retomada' });
    await waitFor(() => names().includes('relatorio.txt'), { message: 'na lista' });
    button('limpar concluídos').click();
  });

  it('lixeira: manda, lista com a data de exclusão e restaura', async () => {
    hideToast();
    button('Mandar para a lixeira').click();
    expect(await toastText()).toBe('Vista do escritório.png foi para a lixeira. Os links dele pararam de funcionar.');
    await waitFor(() => !names().includes('Vista do escritório.png'), { message: 'saiu da lista' });
    await go('#lixeira');
    expect(text('#trash .trash__info')).toMatch(/^Vista do escritório\.png [\d,]+ KB · apagado de vez em \d dias$/);
    button('Restaurar').click();
    await waitFor(() => $('#trash') === null, { message: 'lixeira vazia' });
    await go('#arquivos');
    await waitFor(() => names().includes('Vista do escritório.png'), { message: 'voltou' });
  });
});
