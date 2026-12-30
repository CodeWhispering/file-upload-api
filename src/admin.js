/** Administração: usuários, cotas, tokens, espaço por tipo e limpeza. */
import { formatBytes } from '../server/shared/filetype.js';
import { get, request } from './lib/api.js';
import { closeDialog, errorText, fail, fill, h, openDialog, relTime, showFieldErrors, toast } from './lib/dom.js';

const MB = 1024 * 1024;
let root;

/** O token só aparece uma vez: mostra com botão de copiar e o aviso. */
function showToken(title, name, token) {
  openDialog(
    h('h2', {}, title),
    h('p', {}, `Entregue este token para ${name}. Ele não aparece de novo: se perder, gere outro.`),
    h('pre', { class: 'token', id: 'new-token' }, token),
    h(
      'div',
      { class: 'dialog__actions' },
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn--ghost',
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(token);
              toast('Token copiado.');
            } catch {
              toast('Selecione o token e copie.');
            }
          },
        },
        'Copiar',
      ),
      h('button', { type: 'button', class: 'btn', onclick: closeDialog }, 'Pronto'),
    ),
  );
}

export async function showAdmin(container) {
  root = container;
  const [users, o] = await Promise.all([get('/api/admin/users'), get('/api/admin/overview')]);
  const create = h(
    'form',
    { class: 'new-user', id: 'new-user', novalidate: true },
    h('label', { class: 'field' }, h('span', {}, 'Nome'), h('input', { name: 'name', maxlength: '60', placeholder: 'Ex.: Estúdio de fotografia' }), h('small', { class: 'error', dataset: { error: 'name' } })),
    h('label', { class: 'field' }, h('span', {}, 'Cota (MB)'), h('input', { name: 'quotaMb', type: 'number', min: '1', value: '1024' }), h('small', { class: 'error', dataset: { error: 'quotaMb' } })),
    h('button', { type: 'submit', class: 'btn' }, 'Criar usuário'),
  );
  create.addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = (n) => create.elements.namedItem(n);
    try {
      const r = (await request('/api/admin/users', { method: 'POST', body: { name: el('name').value, quotaMb: Number(el('quotaMb').value) } })).data;
      await showAdmin(root);
      showToken('Usuário criado', r.user.name, r.token);
    } catch (error) {
      if (!showFieldErrors(create, error)) fail(error);
    }
  });
  const maxKind = Math.max(1, ...o.byKind.map((k) => k.bytes));
  fill(
    root,
    h(
      'section',
      { class: 'overview' },
      h('div', { class: 'kpi' }, h('span', {}, 'Arquivos'), h('b', {}, o.files.toLocaleString('pt-BR'))),
      h('div', { class: 'kpi' }, h('span', {}, 'Espaço ocupado'), h('b', {}, formatBytes(o.bytes))),
      h('div', { class: 'kpi' }, h('span', {}, 'Envios em andamento'), h('b', {}, String(o.uploads)), h('small', { class: 'muted' }, o.uploads ? `${formatBytes(o.uploadingBytes)} já recebidos` : '')),
      h(
        'div',
        { class: 'kpi kpi--wide' },
        h('span', {}, 'Limpeza automática'),
        h('small', { class: 'muted' }, `Envios parados há ${o.limits.uploadTtlHours} h e lixeira com mais de ${o.limits.trashDays} dias.`),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn--small btn--ghost',
            id: 'cleanup',
            onclick: async () => {
              try {
                const r = (await request('/api/admin/cleanup', { method: 'POST' })).data;
                toast(`Limpeza: ${r.uploads} envio(s) abandonado(s), ${r.trash} arquivo(s) da lixeira (${formatBytes(r.freed)}), ${r.orphans} sobra(s) no disco.`);
                await showAdmin(root);
              } catch (error) {
                fail(error);
              }
            },
          },
          'Limpar agora',
        ),
      ),
    ),
    o.byKind.length
      ? h(
          'section',
          { class: 'card' },
          h('h2', {}, 'Espaço por tipo'),
          h(
            'ul',
            { class: 'kinds', id: 'by-kind' },
            o.byKind.map((k) => h('li', {}, h('span', {}, k.label), h('span', { class: 'bar' }, h('span', { style: { width: `${(k.bytes / maxKind) * 100}%` } })), h('b', { class: 'mono' }, formatBytes(k.bytes)), h('small', { class: 'muted' }, `${k.files} arquivo(s)`))),
          ),
        )
      : '',
    h(
      'section',
      { class: 'card' },
      h('h2', {}, 'Usuários'),
      create,
      users.items.length
        ? h(
            'div',
            { class: 'table-scroll' },
            h(
              'table',
              { class: 'table', id: 'users' },
              h('thead', {}, h('tr', {}, h('th', {}, 'Usuário'), h('th', {}, 'Uso da cota'), h('th', { class: 'num' }, 'Arquivos'), h('th', {}, 'Cota (MB)'), h('th', {}, 'Token'), h('th', {}, 'Ativo'))),
              h('tbody', {}, users.items.map(userRow)),
            ),
          )
        : h('p', { class: 'empty' }, 'Nenhum usuário ainda. Crie o primeiro: ele recebe um token para entrar.'),
    ),
  );
}

function userRow(u) {
  const used = u.used + u.reserved;
  const pct = Math.min(100, (used / u.quota) * 100);
  const quota = h('input', { type: 'number', min: '1', value: String(Math.round(u.quota / MB)), 'aria-label': `Cota de ${u.name} em MB`, class: 'quota-input' });
  quota.addEventListener('change', async () => {
    try {
      await request(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { quotaMb: Number(quota.value) } });
      toast(`Cota de ${u.name}: ${formatBytes(Number(quota.value) * MB)}.`);
      await showAdmin(root);
    } catch (error) {
      toast(errorText(error));
    }
  });
  return h(
    'tr',
    { class: u.active ? '' : 'is-off', dataset: { id: u.id } },
    h('td', {}, h('b', {}, u.name), h('small', { class: 'block muted' }, `desde ${relTime(u.createdAt)}`)),
    h('td', { class: 'usage' }, h('span', { class: `bar${pct > 90 ? ' is-full' : ''}` }, h('span', { style: { width: `${pct}%` } })), h('small', {}, `${formatBytes(used)} de ${formatBytes(u.quota)}${u.trash ? ` · ${formatBytes(u.trash)} na lixeira` : ''}`)),
    h('td', { class: 'num' }, String(u.files)),
    h('td', {}, quota),
    h(
      'td',
      { class: 'nowrap' },
      h('span', { class: 'mono muted' }, u.tokenHint),
      ' ',
      h(
        'button',
        {
          type: 'button',
          class: 'link',
          onclick: async () => {
            if (!window.confirm(`Gerar um token novo para ${u.name}? O atual para de funcionar na hora.`)) return;
            try {
              const r = (await request(`/api/admin/users/${u.id}/token`, { method: 'POST' })).data;
              await showAdmin(root);
              showToken('Token novo', u.name, r.token);
            } catch (error) {
              fail(error);
            }
          },
        },
        'trocar',
      ),
    ),
    h(
      'td',
      {},
      h(
        'label',
        { class: 'switch' },
        h('input', {
          type: 'checkbox',
          role: 'switch',
          checked: u.active,
          'aria-label': `${u.name} ativo`,
          onchange: async (e) => {
            try {
              await request(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { active: e.target.checked } });
              await showAdmin(root);
            } catch (error) {
              fail(error);
            }
          },
        }),
      ),
    ),
  );
}
