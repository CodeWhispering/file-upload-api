/** Arquivos: soltar para enviar, grade com miniaturas, filtros, detalhe com links, e a lixeira. */
import { formatBytes } from '../server/shared/filetype.js';
import { get, request } from './lib/api.js';
import { $, closeDialog, fail, fill, fullTime, h, openDialog, relTime, toast } from './lib/dom.js';
import { refreshAccount, session } from './main.js';
import { addFiles } from './uploader.js';

const state = { kind: '', q: '', sort: 'recent' };
const KIND_LABEL = { image: 'Imagens', pdf: 'PDF', document: 'Documentos', spreadsheet: 'Planilhas', presentation: 'Apresentações', archive: 'Compactados', audio: 'Áudio', video: 'Vídeo', text: 'Texto' };
let root;

/** Ícone de tipo quando não há miniatura: a extensão num bloco com a cor do tipo. */
const icon = (f) => h('span', { class: `type-icon type-icon--${f.kind}`, 'aria-hidden': 'true' }, (f.name.split('.').pop() || f.kind).slice(0, 4).toUpperCase());

function picker(onFiles, { multiple = true } = {}) {
  const input = h('input', { type: 'file', multiple, hidden: true });
  input.addEventListener('change', () => {
    if (input.files.length) onFiles([...input.files]);
    input.value = '';
  });
  return input;
}
const enqueue = (files, opts = {}) =>
  addFiles(files, {
    ...opts,
    onDone: () => {
      refreshAccount().catch(() => {});
      if (location.hash === '#arquivos' || location.hash === '') loadList().catch(fail);
    },
  });

export async function showFiles(container) {
  root = container;
  const input = picker((files) => enqueue(files));
  const drop = h(
    'section',
    { class: 'drop', id: 'drop', tabindex: '0', role: 'button', 'aria-label': 'Enviar arquivos: solte aqui ou pressione Enter para escolher' },
    h('span', { class: 'drop__icon', 'aria-hidden': 'true' }, '↑'),
    h('span', {}, h('b', {}, 'Solte arquivos aqui'), ' ou ', h('span', { class: 'link' }, 'escolha no computador')),
    h('small', { class: 'muted', id: 'drop-hint' }, ''),
    input,
  );
  drop.addEventListener('click', () => input.click());
  drop.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), input.click()));
  for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => (e.preventDefault(), drop.classList.add('is-over')));
  for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, () => drop.classList.remove('is-over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) enqueue(files);
  });
  const search = h('input', { type: 'search', id: 'search', placeholder: 'Buscar pelo nome', value: state.q, 'aria-label': 'Buscar' });
  let t;
  search.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => ((state.q = search.value.trim()), loadList().catch(fail)), 220);
  });
  fill(
    root,
    drop,
    h('div', { id: 'interrupted' }),
    h(
      'div',
      { class: 'toolbar' },
      h('div', { class: 'chips', id: 'kinds', role: 'group', 'aria-label': 'Tipo' }),
      h('div', { class: 'toolbar__right' }, search, h('select', { id: 'sort', 'aria-label': 'Ordem', onchange: (e) => ((state.sort = e.target.value), loadList().catch(fail)) }, [['recent', 'Mais recentes'], ['oldest', 'Mais antigos'], ['name', 'Nome'], ['size', 'Maiores']].map(([v, l]) => h('option', { value: v, selected: v === state.sort }, l)))),
    ),
    h('ul', { class: 'grid-files', id: 'files' }),
  );
  const limits = session.limits;
  $('#drop-hint').textContent = `Até ${formatBytes(limits.maxFileSize)} por arquivo, enviado em partes de ${formatBytes(limits.chunkSize)}: se a conexão cair, continua de onde parou.`;
  await Promise.all([loadList(), loadInterrupted()]);
}

/** Envios que ficaram pela metade (página fechada, queda de conexão): escolher o mesmo arquivo retoma. */
async function loadInterrupted() {
  const { items } = await get('/api/uploads');
  const box = $('#interrupted');
  if (!box) return;
  fill(
    box,
    items.length
      ? h(
          'section',
          { class: 'interrupted' },
          h('h2', {}, 'Envios interrompidos'),
          h(
            'ul',
            {},
            items.map((u) => {
              const input = picker((files) => {
                const f = files[0];
                if (f.size !== u.size) return toast(`Esse não é o mesmo arquivo: "${u.name}" tem ${formatBytes(u.size)}.`);
                box.querySelector(`[data-id="${u.id}"]`)?.remove();
                return enqueue([f], { resumeId: u.id });
              }, { multiple: false });
              return h(
                'li',
                { dataset: { id: u.id } },
                h('span', { class: 'interrupted__name' }, h('b', {}, u.name), h('small', { class: 'muted' }, ` ${formatBytes(u.received)} de ${formatBytes(u.size)} · descartado ${relTime(u.expiresAt)}`)),
                h('div', { class: 'bar bar--small' }, h('span', { style: { width: `${u.progress * 100}%` } })),
                h('button', { type: 'button', class: 'btn btn--small', onclick: () => input.click() }, 'Continuar…'),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn--small btn--ghost',
                    onclick: async () => {
                      await request(`/api/uploads/${u.id}`, { method: 'DELETE' }).catch(fail);
                      await Promise.all([loadInterrupted(), refreshAccount()]);
                    },
                  },
                  'Descartar',
                ),
                input,
              );
            }),
          ),
        )
      : '',
  );
}

async function loadList() {
  const p = new URLSearchParams({ sort: state.sort });
  if (state.q) p.set('q', state.q);
  if (state.kind) p.set('kind', state.kind);
  const data = await get(`/api/files?${p}`);
  if (!$('#files')) return;
  const all = Object.values(data.kinds).reduce((a, b) => a + b, 0);
  fill(
    $('#kinds'),
    h('button', { type: 'button', class: 'chip', 'aria-pressed': String(!state.kind), onclick: () => ((state.kind = ''), loadList().catch(fail)) }, 'Todos', h('span', {}, String(all))),
    Object.entries(KIND_LABEL)
      .filter(([k]) => data.kinds[k] || state.kind === k)
      .map(([k, l]) => h('button', { type: 'button', class: 'chip', 'aria-pressed': String(state.kind === k), dataset: { kind: k }, onclick: () => ((state.kind = state.kind === k ? '' : k), loadList().catch(fail)) }, l, h('span', {}, String(data.kinds[k] ?? 0)))),
  );
  fill(
    $('#files'),
    data.items.length
      ? data.items.map((f) =>
          h(
            'li',
            { class: 'file', dataset: { id: f.id } },
            h(
              'button',
              { type: 'button', class: 'file__open', onclick: () => detail(f.id), 'aria-label': `${f.name}, ${formatBytes(f.size)}` },
              h('span', { class: 'file__preview' }, f.thumbnailUrl ? h('img', { src: f.thumbnailUrl, alt: '', loading: 'lazy' }) : icon(f)),
              h('span', { class: 'file__name' }, f.name),
              h('span', { class: 'file__meta' }, `${formatBytes(f.size)} · ${relTime(f.createdAt)}`),
            ),
          ),
        )
      : h('li', { class: 'empty' }, state.q || state.kind ? 'Nenhum arquivo com esses filtros.' : 'Nenhum arquivo ainda. Solte o primeiro aí em cima.'),
  );
}

// ------------------------------------------------------------------ detalhe
const DURATIONS = [
  [60, '1 hora'],
  [60 * 24, '1 dia'],
  [60 * 24 * 7, '7 dias'],
  [60 * 24 * 30, '30 dias'],
];
const LINK_STATE = { active: 'Ativo', expired: 'Expirado', used: 'Limite atingido', revoked: 'Desativado' };

async function detail(id) {
  let f;
  try {
    f = await get(`/api/files/${id}`);
  } catch (error) {
    return fail(error);
  }
  const reload = async () => {
    await loadList();
    await detail(id);
  };
  const rename = h('input', { name: 'name', id: 'rename', value: f.name, maxlength: '150', 'aria-label': 'Nome do arquivo' });
  const renameForm = h('form', { class: 'rename' }, rename, h('button', { type: 'submit', class: 'btn btn--small btn--ghost' }, 'Renomear'));
  renameForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = (await request(`/api/files/${id}`, { method: 'PATCH', body: { name: rename.value } })).data;
      toast(`Agora se chama ${r.name}.`);
      await reload();
    } catch (error) {
      fail(error);
    }
  });
  const linkForm = h(
    'form',
    { class: 'link-form', id: 'link-form' },
    h('label', { class: 'field' }, h('span', {}, 'Vale por'), h('select', { name: 'expires' }, DURATIONS.map(([m, l]) => h('option', { value: String(m), selected: m === 60 * 24 * 7 }, l)))),
    h('label', { class: 'field' }, h('span', {}, 'Limite de downloads'), h('input', { name: 'max', type: 'number', min: '1', max: '10000', placeholder: 'sem limite' })),
    f.viewUrl ? h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'inline' }), 'Abrir no navegador') : '',
    h('button', { type: 'submit', class: 'btn btn--small' }, 'Criar link'),
  );
  linkForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = (n) => linkForm.elements.namedItem(n);
    try {
      const l = (await request(`/api/files/${id}/links`, { method: 'POST', body: { expiresInMinutes: Number(el('expires').value), maxDownloads: el('max').value ? Number(el('max').value) : null, inline: el('inline')?.checked ?? false } })).data;
      await copy(location.origin + l.url, 'Link criado e copiado.');
      await detail(id);
    } catch (error) {
      fail(error);
    }
  });
  const dims = f.width ? ` · ${f.width} × ${f.height} px` : '';
  openDialog(
    h(
      'div',
      { class: 'detail' },
      h('div', { class: 'detail__preview' }, f.thumbnailUrl ? h('img', { src: f.thumbnailUrl, alt: `Miniatura de ${f.name}` }) : icon(f)),
      h(
        'div',
        { class: 'detail__info' },
        h('h2', { id: 'detail-name' }, f.name),
        h('p', { class: 'muted' }, `${f.typeLabel} · ${formatBytes(f.size)}${dims}`),
        h(
          'dl',
          { class: 'meta' },
          h('div', {}, h('dt', {}, 'Tipo real'), h('dd', { class: 'mono' }, f.mime)),
          h('div', {}, h('dt', {}, 'Enviado'), h('dd', {}, fullTime(f.createdAt))),
          h('div', {}, h('dt', {}, 'Downloads'), h('dd', {}, String(f.downloads))),
          h('div', {}, h('dt', {}, 'SHA-256'), h('dd', { class: 'mono hash', title: f.sha256 }, f.sha256)),
        ),
        h(
          'div',
          { class: 'row' },
          h('a', { class: 'btn', href: f.downloadUrl, download: f.name }, 'Baixar'),
          f.viewUrl ? h('a', { class: 'btn btn--ghost', href: f.viewUrl, target: '_blank', rel: 'noopener' }, 'Abrir') : '',
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn--ghost btn--danger',
              onclick: async () => {
                try {
                  await request(`/api/files/${id}`, { method: 'DELETE' });
                  closeDialog();
                  toast(`${f.name} foi para a lixeira. Os links dele pararam de funcionar.`);
                  await Promise.all([loadList(), refreshAccount()]);
                } catch (error) {
                  fail(error);
                }
              },
            },
            'Mandar para a lixeira',
          ),
        ),
        renameForm,
      ),
    ),
    h(
      'section',
      { class: 'links' },
      h('h3', {}, 'Links para compartilhar'),
      h('p', { class: 'muted small' }, 'Quem tiver o link baixa sem entrar no Baú, até ele expirar, atingir o limite ou ser desativado.'),
      linkForm,
      f.links.length
        ? h(
            'ul',
            { class: 'link-list', id: 'links' },
            f.links.map((l) =>
              h(
                'li',
                { class: `link-item link-item--${l.state}` },
                h('span', { class: `state state--${l.state}` }, LINK_STATE[l.state]),
                h('span', { class: 'link-item__info' }, `${l.downloads}${l.maxDownloads ? ` de ${l.maxDownloads}` : ''} download(s) · ${l.state === 'expired' ? 'expirou' : 'expira'} ${relTime(l.expiresAt)}${l.inline ? ' · abre no navegador' : ''}`),
                l.state === 'active' ? h('button', { type: 'button', class: 'link', onclick: () => copy(location.origin + l.url, 'Link copiado.') }, 'copiar') : '',
                l.state === 'active'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'link link--danger',
                        onclick: async () => {
                          await request(`/api/links/${l.id}`, { method: 'DELETE' }).catch(fail);
                          await detail(id);
                        },
                      },
                      'desativar',
                    )
                  : '',
              ),
            ),
          )
        : '',
    ),
    h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, 'Fechar')),
  ).classList.add('dialog--wide');
  $('#dialog').addEventListener('close', () => $('#dialog').classList.remove('dialog--wide'), { once: true });
  return undefined;
}

async function copy(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast(`${message.replace(' e copiado', '')} Copie: ${text}`);
  }
}

// ------------------------------------------------------------------ lixeira
export async function showTrash(container) {
  root = container;
  const data = await get('/api/files?trash=true&sort=recent&pageSize=200');
  const freed = data.items.reduce((s, f) => s + f.size, 0);
  fill(
    root,
    h(
      'section',
      { class: 'card' },
      h(
        'header',
        { class: 'card__head' },
        h('div', {}, h('h2', {}, 'Lixeira'), h('p', { class: 'muted small' }, `Os arquivos ficam aqui por ${session.limits.trashDays} dias e ainda contam na cota. Depois são apagados de vez, automaticamente.`)),
        data.items.length
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn btn--danger',
                id: 'empty-trash',
                onclick: async () => {
                  if (!window.confirm(`Apagar de vez ${data.items.length} arquivo(s) (${formatBytes(freed)})? Não dá para desfazer.`)) return;
                  try {
                    const r = (await request('/api/trash/empty', { method: 'POST' })).data;
                    toast(`${r.deleted} arquivo(s) apagados; ${formatBytes(r.freed)} liberados.`);
                    await Promise.all([showTrash(root), refreshAccount()]);
                  } catch (error) {
                    fail(error);
                  }
                },
              },
              `Esvaziar (${formatBytes(freed)})`,
            )
          : '',
      ),
      data.items.length
        ? h(
            'ul',
            { class: 'trash', id: 'trash' },
            data.items.map((f) =>
              h(
                'li',
                { class: 'trash__item', dataset: { id: f.id } },
                h('span', { class: 'trash__thumb' }, f.thumbnailUrl ? h('img', { src: f.thumbnailUrl, alt: '' }) : icon(f)),
                h('span', { class: 'trash__info' }, h('b', {}, f.name), h('small', { class: 'muted' }, `${formatBytes(f.size)} · apagado de vez ${relTime(f.purgeAt)}`)),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn--small',
                    onclick: async () => {
                      await request(`/api/files/${f.id}/restore`, { method: 'POST' }).catch(fail);
                      toast(`${f.name} voltou para os arquivos.`);
                      await showTrash(root);
                    },
                  },
                  'Restaurar',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn--small btn--ghost btn--danger',
                    onclick: async () => {
                      if (!window.confirm(`Apagar "${f.name}" de vez?`)) return;
                      try {
                        await request(`/api/files/${f.id}/permanent`, { method: 'DELETE' });
                        await Promise.all([showTrash(root), refreshAccount()]);
                      } catch (error) {
                        fail(error);
                      }
                    },
                  },
                  'Apagar de vez',
                ),
              ),
            ),
          )
        : h('p', { class: 'empty' }, 'A lixeira está vazia.'),
    ),
  );
}
