# Segurança

> Revisão de código focada em segurança feita em dezembro de 2026. **Não é uma auditoria independente nem um teste de invasão (pentest).** Antes de usar com dados de clientes, faça uma avaliação profissional.

Projeto: **#39 API de upload de arquivos**.

## O que foi conferido e está certo

- Tipo do arquivo pelo conteúdo, não pela extensão; executáveis e scripts sempre bloqueados; nome de arquivo limpo (sem `../`).
- Download com `Content-Disposition: attachment`, `nosniff` e CSP `sandbox`; só imagem, PDF, áudio, vídeo e texto simples abrem no navegador, sempre em sandbox; SVG e HTML nunca (evita XSS).
- Links de compartilhamento assinados com HMAC (comparação em tempo constante), com validade e limite de downloads.
- Cada consulta filtra pelo dono do arquivo (um usuário não vê arquivo de outro), cotas por usuário e upload retomável com limite de tamanho.

## O que a revisão encontrou e foi corrigido

| Gravidade | Problema | Correção |
| --- | --- | --- |
| Média | Sem `ADMIN_KEY`, o servidor subia mesmo exposto na rede e só avisava no console: qualquer um criaria usuários e mudaria cotas. | Com `HOST` fora do seu computador, o servidor não sobe sem a `ADMIN_KEY`. |

## Recomendações antes de usar em produção

- Para arquivos de terceiros, passe um antivírus (ClamAV) antes de liberar o download.
- O `SECRET` assina os links: se vazar, troque (os links antigos param de valer).

## Como avisar sobre uma falha

Não abra issue pública. Use **Security → Report a vulnerability** neste repositório (aviso privado), com o passo a passo para reproduzir.
