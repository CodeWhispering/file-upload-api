/** Descrição OpenAPI 3.1 (servida em /api/openapi.json). */
const ok = (description) => ({ 200: { description } });
const err = (status, description) => ({ [status]: { description } });
const q = (name, description, schema = { type: 'string' }) => ({ name, in: 'query', schema, description });
const id = { name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-z2-9]{16}$' } };
const auth = { security: [{ apiKey: [] }] };
const json = (properties, required = []) => ({ required: true, content: { 'application/json': { schema: { type: 'object', required, properties } } } });

export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Baú — API de upload de arquivos',
    version: '1.0.0',
    description: 'Envio em partes que retoma de onde parou (POST cria o envio, PATCH com Upload-Offset manda cada parte), tipo detectado pelo conteúdo, cota por usuário, miniaturas, lixeira, links temporários assinados e limpeza automática. Autenticação por X-Api-Key: token do usuário (bau_…) ou ADMIN_KEY.',
    license: { name: 'MIT' },
  },
  servers: [{ url: '/' }],
  components: { securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-Api-Key' } } },
  paths: {
    '/api/health': { get: { summary: 'Limites (tamanho da parte e do arquivo, tipos aceitos)', responses: ok('OK') } },
    '/api/me': { get: { ...auth, summary: 'Quem é a chave: admin ou usuário (com cota usada, reservada e livre)', responses: ok('OK') } },
    '/api/uploads': {
      get: { ...auth, summary: 'Envios em andamento (para retomar)', responses: ok('{ items }') },
      post: { ...auth, summary: 'Começa um envio e reserva o espaço', requestBody: json({ name: { type: 'string' }, size: { type: 'integer' }, sha256: { type: 'string', description: 'opcional: confere o arquivo inteiro no fim' } }, ['name', 'size']), responses: { 201: { description: '{ id, chunkSize, received }' }, ...err(413, 'quota_exceeded') } },
    },
    '/api/uploads/{id}': {
      get: { ...auth, summary: 'Quanto já chegou (received)', parameters: [id], responses: ok('OK') },
      patch: {
        ...auth,
        summary: 'Manda uma parte',
        parameters: [id, { name: 'Upload-Offset', in: 'header', required: true, schema: { type: 'integer' } }, { name: 'Upload-Checksum', in: 'header', schema: { type: 'string' }, description: 'sha256 <base64> da parte' }],
        requestBody: { required: true, content: { 'application/offset+octet-stream': { schema: { type: 'string', format: 'binary' } } } },
        responses: { 200: { description: 'Parte recebida: { status: partial, upload }' }, 201: { description: 'Arquivo completo: { status: complete, file }' }, ...err(409, 'offset_mismatch (details.received)'), ...err(415, 'type_not_allowed: o conteúdo real não é aceito'), ...err(460, 'checksum_mismatch da parte') },
      },
      delete: { ...auth, summary: 'Cancela e libera o espaço', parameters: [id], responses: { 204: { description: 'Cancelado' } } },
    },
    '/api/files': { get: { ...auth, summary: 'Arquivos (miniaturas com endereço assinado de 1 hora)', parameters: [q('q', 'busca no nome'), q('kind', 'image, pdf, document…'), q('sort', 'recent, oldest, name ou size'), q('trash', 'true = lixeira'), q('page', ''), q('pageSize', '')], responses: ok('{ items, total, kinds }') } },
    '/api/files/{id}': {
      get: { ...auth, summary: 'Detalhe com links e endereços de download (10 minutos)', parameters: [id], responses: ok('OK') },
      patch: { ...auth, summary: 'Renomeia (a extensão real é mantida)', parameters: [id], requestBody: json({ name: { type: 'string' } }, ['name']), responses: ok('OK') },
      delete: { ...auth, summary: 'Manda para a lixeira (e desativa os links)', parameters: [id], responses: ok('OK') },
    },
    '/api/files/{id}/restore': { post: { ...auth, summary: 'Tira da lixeira', parameters: [id], responses: ok('OK') } },
    '/api/files/{id}/permanent': { delete: { ...auth, summary: 'Apaga de vez (só da lixeira)', parameters: [id], responses: { 204: { description: 'Apagado' } } } },
    '/api/trash/empty': { post: { ...auth, summary: 'Esvazia a lixeira', responses: ok('{ deleted, freed }') } },
    '/api/files/{id}/links': { post: { ...auth, summary: 'Link temporário assinado', parameters: [id], requestBody: json({ expiresInMinutes: { type: 'integer', minimum: 5, maximum: 43200 }, maxDownloads: { type: ['integer', 'null'] }, inline: { type: 'boolean', description: 'abrir no navegador (imagens, PDF, áudio, vídeo, texto)' } }), responses: { 201: { description: '{ id, url, expiresAt, state }' } } } },
    '/api/links/{id}': { delete: { ...auth, summary: 'Desativa o link', parameters: [id], responses: ok('OK') } },
    '/s/{link}/{exp}/{sig}': { get: { summary: 'Download pelo link compartilhado (conta downloads; 410 se expirou, foi desativado ou atingiu o limite)', responses: { 200: { description: 'Arquivo' }, 206: { description: 'Faixa (Range)' } } } },
    '/api/admin/users': { get: { ...auth, summary: 'Usuários com uso da cota', responses: ok('{ items }') }, post: { ...auth, summary: 'Cria usuário (o token aparece só nesta resposta)', requestBody: json({ name: { type: 'string' }, quotaMb: { type: 'number' } }, ['name', 'quotaMb']), responses: { 201: { description: '{ user, token }' } } } },
    '/api/admin/users/{id}': { patch: { ...auth, summary: 'Nome, cota ou ativo', responses: ok('OK') } },
    '/api/admin/users/{id}/token': { post: { ...auth, summary: 'Troca o token (o antigo para de valer)', responses: ok('{ user, token }') } },
    '/api/admin/overview': { get: { ...auth, summary: 'Espaço por tipo e envios em andamento', responses: ok('OK') } },
    '/api/admin/cleanup': { post: { ...auth, summary: 'Roda a limpeza agora', responses: ok('{ uploads, trash, freed, links, orphans }') } },
  },
};
