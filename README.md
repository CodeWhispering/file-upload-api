![Baú — API de upload de arquivos](.github/banner.png)

# Baú — API de upload de arquivos

[![Testes](https://github.com/CodeWhispering/file-upload-api/actions/workflows/testes.yml/badge.svg)](https://github.com/CodeWhispering/file-upload-api/actions/workflows/testes.yml)

API e painel para guardar e compartilhar arquivos, feitos em Node.js com SQLite embutido. O Baú cuida dos problemas difíceis de um upload de verdade:

- **envio em partes que retoma de onde parou**, mesmo depois de fechar a página;
- **tipo detectado pelo conteúdo**, não pela extensão;
- **cota por usuário**;
- **miniaturas** de imagens;
- **links temporários assinados**, com limite de downloads;
- **lixeira** e **limpeza automática**.

![Baú — arquivos com miniaturas e envio em andamento](screenshots/desktop.png)

## O problema

O upload "simples" (um `<input type="file">` com POST) quebra de várias formas. Um arquivo grande cai no meio e precisa recomeçar do zero. Um `.pdf` que na verdade é um executável passa batido, porque só a extensão foi conferida. Um usuário enche o disco. E links "secretos" que nunca expiram acabam circulando por aí. Aqui cada uma dessas situações tem uma regra e um teste:

| Regra | Como funciona |
|---|---|
| **Envio em partes, retomável** | `POST /api/uploads` reserva o espaço e devolve o tamanho da parte. Cada parte vai num `PATCH` com o cabeçalho `Upload-Offset`, no estilo do protocolo tus. Se o offset não bater, a resposta `409` diz de onde continuar. Uma parte cortada no meio não conta: a próxima escreve por cima |
| **Integridade** | Cada parte pode vir com `Upload-Checksum: sha256 <base64>`, e o painel manda sempre que o navegador oferece a Web Crypto (HTTPS ou localhost). Se a parte chegou corrompida, a resposta é `460` e nada avança. O SHA-256 do arquivo inteiro também é calculado e guardado; se o cliente informou um no início e ele não bate, o arquivo é descartado |
| **Tipo pelo conteúdo** | Os primeiros bytes dizem o que o arquivo é: JPEG, PNG, WebP, HEIC, PDF, Word, Excel e PowerPoint (pelos nomes de dentro do ZIP), ODF, MP3, MP4, ZIP e outros. **Executáveis (Windows, Linux, macOS), scripts com `#!` e HTML nunca entram**, mesmo com nome de PDF. Os outros tipos são liberados por categoria (`ALLOWED_KINDS`) |
| **Extensão honesta** | `foto.jpg` que na verdade é PNG é salvo como `foto.png`. Ao renomear, a extensão real se mantém |
| **Cota** | O espaço é reservado no começo do envio (dois envios grandes ao mesmo tempo não estouram a cota) e liberado se o envio for cancelado ou abandonado. A lixeira conta na cota até ser esvaziada. A mensagem de recusa diz quanto resta |
| **Miniaturas** | Imagens ganham uma miniatura WebP de até 480 px, girada pela orientação EXIF (foto de celular "deitada" sai em pé), e as medidas reais. Imagens com mais de 50 megapixels são recusadas pelo decodificador (proteção contra bomba de descompressão) |
| **Links assinados** | `/s/<id>/<expira>/<assinatura HMAC>`: o link vale de 5 minutos a 30 dias, pode ter limite de downloads e pode ser desativado. Um `HEAD` (a prévia que aplicativos de mensagem fazem) não gasta download. Miniaturas e o download do dono também usam endereços assinados, de 1 hora e 10 minutos |
| **Download seguro** | `Content-Disposition` com o nome em UTF-8, `nosniff` e CSP `sandbox`. Só imagens, PDF, áudio, vídeo e texto abrem no navegador; SVG sempre baixa (ele pode ter script). Há suporte a `Range`, para vídeo e para retomar downloads |
| **Limpeza automática** | Ao iniciar e a cada 30 minutos, a limpeza remove envios parados há mais de 24 horas, arquivos na lixeira há mais de 7 dias, links vencidos há 30 dias e sobras no disco sem registro no banco (de uma queda do servidor, por exemplo) |
| **Usuários sem senha guardada** | O administrador cria o usuário e recebe o token (`bau_…`) uma única vez; o banco guarda só o hash. Trocar o token invalida o antigo na hora |

## Funcionalidades

- **Arquivos**:
  - área para soltar arquivos (ou escolher no computador);
  - bandeja de envios com progresso, velocidade, tempo restante, pausar, continuar e cancelar;
  - **envios interrompidos** listados para continuar escolhendo o mesmo arquivo; um arquivo de tamanho diferente é recusado;
  - grade com miniaturas;
  - filtro por tipo, busca e ordenação;
  - barra de cota no topo.
- **Detalhe**:
  - tipo real, medidas, SHA-256 e downloads;
  - baixar, abrir no navegador e renomear;
  - criar link (validade, limite, abrir no navegador), copiar e desativar;
  - mandar para a lixeira.
- **Lixeira**: data em que cada arquivo será apagado de vez, restaurar, apagar de vez e esvaziar.
- **Administração**:
  - arquivos e espaço por tipo;
  - envios em andamento;
  - limpeza manual;
  - usuários com uso da cota, mudança de cota, ativar ou desativar e troca de token.

## Endpoints

Documentação OpenAPI em `GET /api/openapi.json`. Autenticação pelo cabeçalho `X-Api-Key`: o token do usuário para os arquivos e a `ADMIN_KEY` para a administração.

| Método | Rota | O que faz |
|---|---|---|
| GET | `/api/me` | Quem é a chave; cota usada, reservada e livre |
| GET · POST | `/api/uploads` | Envios em andamento · começa um envio (`name`, `size`, `sha256` opcional) |
| GET · PATCH · DELETE | `/api/uploads/:id` | Quanto chegou · manda uma parte · cancela |
| GET | `/api/files?q=&kind=&sort=&trash=` | Arquivos ou lixeira |
| GET · PATCH · DELETE | `/api/files/:id` | Detalhe · renomeia · manda para a lixeira |
| POST | `/api/files/:id/restore` | Tira da lixeira |
| DELETE | `/api/files/:id/permanent` | Apaga de vez |
| POST | `/api/trash/empty` | Esvazia a lixeira |
| POST | `/api/files/:id/links` · DELETE `/api/links/:id` | Cria ou desativa um link |
| GET | `/s/…` · `/d/…` · `/v/…` · `/t/…` | Link compartilhado, download e visualização do dono, miniatura |
| GET · POST · PATCH | `/api/admin/users` · `/api/admin/users/:id` | Usuários e cotas |
| POST | `/api/admin/users/:id/token` | Troca o token |
| GET · POST | `/api/admin/overview` · `/api/admin/cleanup` | Visão geral · limpeza agora |

Enviar um arquivo pela linha de comando (partes de 5 MB):

```bash
# 1. começa o envio
curl -X POST http://localhost:3018/api/uploads -H "X-Api-Key: $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"video.mp4","size":12000000}'
# → { "id": "k7p…", "chunkSize": 5242880, "received": 0 }

# 2. manda cada parte com o offset (repita com 5242880 e 10485760)
dd if=video.mp4 bs=5242880 count=1 skip=0 2>/dev/null | curl -X PATCH http://localhost:3018/api/uploads/k7p… \
  -H "X-Api-Key: $TOKEN" -H "Content-Type: application/offset+octet-stream" -H "Upload-Offset: 0" --data-binary @-
```

## Tecnologias

- **Node.js 22.13+** com `node:http`, `node:sqlite` e `node:crypto` (SHA-256 e HMAC).
- **sharp** (libvips) para as miniaturas. É a **única dependência de produção**; sem ele, tudo funciona e só as miniaturas ficam de fora.
- Detecção de tipo, nomes seguros (sem caminho e sem nomes reservados do Windows, como `CON`) e tamanhos legíveis em JavaScript puro, em `server/shared/filetype.js`.
- Infraestrutura HTTP compartilhada pelos projetos desde o #30. Aqui ela ganhou os cabeçalhos `Upload-Offset` e `Upload-Checksum` no CORS.
- Painel em JavaScript sem framework, com **Vite**. O envio usa XHR, por causa do progresso de upload. Fontes Rubik e Space Mono (Fontsource).
- **Vitest** + **jsdom** nos testes.

## Configuração

Copie `.env.example` para `.env`.

| Variável | Padrão | Uso |
|---|---|---|
| `PORT` / `HOST` | `3018` / `127.0.0.1` | Onde o servidor escuta |
| `STORAGE_DIR` | `data` | Arquivos, miniaturas e banco. Fica no `.gitignore` |
| `ADMIN_KEY` | vazio | Chave do administrador (mínimo de 16 caracteres). **Vazio = qualquer um cria usuários e muda cotas**: use só em máquina local e defina a chave antes de expor o servidor. Com `HOST` fora do seu computador, o servidor não sobe sem ela |
| `SECRET` | vazio | Assina os links (mínimo de 32 caracteres). Se ficar vazio, é criado uma vez em `STORAGE_DIR/secret.key` |
| `MAX_FILE_MB` · `CHUNK_MB` | `512` · `5` | Tamanho máximo do arquivo e de cada parte |
| `ALLOWED_KINDS` | todos os seguros | `image, pdf, document, spreadsheet, presentation, archive, audio, video, text` |
| `UPLOAD_TTL_HOURS` · `TRASH_DAYS` · `CLEANUP_MINUTES` | `24` · `7` · `30` | Envio abandonado, prazo da lixeira e intervalo da limpeza |
| `CORS_ORIGINS` · `RATE_LIMIT` · `TRUST_PROXY` | vazio · `600` · `false` | Origens liberadas, limite por minuto, proxy reverso |

Se houver um proxy reverso na frente (Nginx, Caddy), ajuste nele o tamanho máximo do corpo para pelo menos `CHUNK_MB`.

## Instalação e execução

> **No Windows:** dois cliques em `iniciar.bat` instalam as dependências (só na primeira vez) e abrem o projeto.

Requer Node.js 22.13 ou mais novo. O `npm install` baixa o sharp já compilado para Windows, Linux e macOS.

```bash
npm install
npm run dev      # API em :3018 e painel em http://localhost:5173
```

Entre com a `ADMIN_KEY` (ou com qualquer valor, se ela estiver vazia e só no seu computador), crie um usuário e entre de novo com o token dele.

Para usar como em produção:

```bash
npm run build
npm start        # tudo em http://localhost:3018
```

## Estrutura

```
file-upload-api/
├── server/
│   ├── index.js              # .env, segredo, limpeza periódica e servidor
│   ├── app.js                # Rotas, autenticação, entrega com Range e cabeçalhos seguros
│   ├── storage.js            # Usuários, cota, envio em partes, arquivos, lixeira, links, limpeza
│   ├── thumbnail.js          # Miniatura com o sharp
│   ├── shared/filetype.js    # Tipo pelo conteúdo, nome seguro, tamanhos
│   └── db.js · http.js · openapi.js · shared/text.js
├── src/
│   ├── uploader.js           # Fila de envios: partes, SHA-256, progresso, pausa, retomada
│   ├── files.js              # Arquivos, detalhe, links e lixeira
│   ├── admin.js              # Usuários e espaço
│   └── main.js · lib/ · style.css
└── tests/
```

## Testes

```bash
npm test
```

42 testes:

- **Regras**:
  - tipos pelos primeiros bytes, incluindo o Office dentro do ZIP;
  - executável, script e HTML disfarçados;
  - texto UTF-8 com o caractere cortado no fim da amostra;
  - extensões e apelidos;
  - nomes seguros;
  - `Content-Disposition` com acento;
  - faixas `Range`.
- **API real** com arquivos de verdade numa pasta temporária e o relógio controlado:
  - token mostrado uma vez;
  - **imagem em 3 partes com SHA-256, miniatura e medidas**;
  - offset errado, parte grande demais e parte corrompida;
  - cota e reserva;
  - cancelar;
  - **executável com nome de PDF recusado e apagado do disco**;
  - PNG com nome .jpg;
  - **foto com EXIF 6 girada**;
  - busca com `%` literal;
  - download assinado com `Range`, assinatura adulterada e prazo vencido;
  - **link com limite de downloads, desativado e vencido**;
  - lixeira e cota;
  - **limpeza de envio abandonado, lixeira vencida e sobras no disco**;
  - administração e troca de token.
- **Painel (jsdom)** contra o servidor real, com envio de verdade por XHR:
  - token e cota;
  - filtros;
  - **envio em partes concluído e executável recusado na bandeja**;
  - **envio interrompido retomado com o mesmo arquivo** (e recusado com outro);
  - detalhe, link copiado e desativado;
  - renomear;
  - lixeira;
  - administração (usuário novo, cota, desativar, trocar token, limpeza).
- **Infraestrutura HTTP** compartilhada.

## Capturas de tela

O estúdio e os arquivos das capturas são fictícios. As imagens são composições geradas pelo roteiro das capturas, e tudo foi enviado pela própria API.

| Detalhe e links | Imagem | Lixeira |
|---|---|---|
| ![Detalhe com links temporários](screenshots/detail.png) | ![Detalhe de imagem com miniatura](screenshots/image.png) | ![Lixeira com prazo](screenshots/trash.png) |

| Administração | Celular |
|---|---|
| ![Usuários, cotas e espaço por tipo](screenshots/admin.png) | ![Arquivos no celular](screenshots/mobile.png) |

## Revisão de segurança

O que foi conferido, o que foi corrigido e o que falta antes de produção está em [SECURITY.md](SECURITY.md).

## Licença

MIT
