/**
 * Tipo do arquivo pelo conteúdo (os primeiros bytes), não pela extensão nem pelo Content-Type
 * que o cliente manda: um .jpg que na verdade é um executável é tratado como executável.
 * Código puro: recebe um Uint8Array com o começo do arquivo (4 KB bastam).
 */

export const KINDS = {
  image: 'Imagem',
  pdf: 'PDF',
  document: 'Documento',
  spreadsheet: 'Planilha',
  presentation: 'Apresentação',
  archive: 'Arquivo compactado',
  audio: 'Áudio',
  video: 'Vídeo',
  text: 'Texto',
  executable: 'Executável',
  web: 'Página ou script',
  unknown: 'Desconhecido',
};

/** Nunca aceitos, mesmo que liberados por engano: rodam código no computador ou no navegador. */
export const ALWAYS_BLOCKED = ['executable', 'web'];

const T = (mime, ext, kind, label) => ({ mime, ext, kind, label });
export const TYPES = {
  jpeg: T('image/jpeg', 'jpg', 'image', 'Imagem JPEG'),
  png: T('image/png', 'png', 'image', 'Imagem PNG'),
  gif: T('image/gif', 'gif', 'image', 'Imagem GIF'),
  webp: T('image/webp', 'webp', 'image', 'Imagem WebP'),
  avif: T('image/avif', 'avif', 'image', 'Imagem AVIF'),
  heic: T('image/heic', 'heic', 'image', 'Imagem HEIC (iPhone)'),
  bmp: T('image/bmp', 'bmp', 'image', 'Imagem BMP'),
  tiff: T('image/tiff', 'tif', 'image', 'Imagem TIFF'),
  svg: T('image/svg+xml', 'svg', 'image', 'Imagem SVG'),
  pdf: T('application/pdf', 'pdf', 'pdf', 'Documento PDF'),
  docx: T('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx', 'document', 'Documento do Word'),
  xlsx: T('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx', 'spreadsheet', 'Planilha do Excel'),
  pptx: T('application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx', 'presentation', 'Apresentação do PowerPoint'),
  odt: T('application/vnd.oasis.opendocument.text', 'odt', 'document', 'Documento ODF'),
  ods: T('application/vnd.oasis.opendocument.spreadsheet', 'ods', 'spreadsheet', 'Planilha ODF'),
  odp: T('application/vnd.oasis.opendocument.presentation', 'odp', 'presentation', 'Apresentação ODF'),
  ole: T('application/x-ole-storage', 'doc', 'document', 'Documento antigo do Office'),
  zip: T('application/zip', 'zip', 'archive', 'Arquivo ZIP'),
  gzip: T('application/gzip', 'gz', 'archive', 'Arquivo GZIP'),
  '7z': T('application/x-7z-compressed', '7z', 'archive', 'Arquivo 7-Zip'),
  rar: T('application/vnd.rar', 'rar', 'archive', 'Arquivo RAR'),
  mp3: T('audio/mpeg', 'mp3', 'audio', 'Áudio MP3'),
  wav: T('audio/wav', 'wav', 'audio', 'Áudio WAV'),
  ogg: T('audio/ogg', 'ogg', 'audio', 'Áudio OGG'),
  flac: T('audio/flac', 'flac', 'audio', 'Áudio FLAC'),
  m4a: T('audio/mp4', 'm4a', 'audio', 'Áudio M4A'),
  mp4: T('video/mp4', 'mp4', 'video', 'Vídeo MP4'),
  mov: T('video/quicktime', 'mov', 'video', 'Vídeo QuickTime'),
  webm: T('video/webm', 'webm', 'video', 'Vídeo WebM'),
  csv: T('text/csv', 'csv', 'text', 'Texto CSV'),
  json: T('application/json', 'json', 'text', 'JSON'),
  md: T('text/markdown', 'md', 'text', 'Texto Markdown'),
  txt: T('text/plain', 'txt', 'text', 'Texto'),
  exe: T('application/x-msdownload', 'exe', 'executable', 'Programa do Windows'),
  elf: T('application/x-executable', 'elf', 'executable', 'Programa do Linux'),
  macho: T('application/x-mach-binary', 'macho', 'executable', 'Programa do macOS'),
  script: T('text/x-shellscript', 'sh', 'executable', 'Script com interpretador (#!)'),
  html: T('text/html', 'html', 'web', 'Página HTML'),
  unknown: T('application/octet-stream', 'bin', 'unknown', 'Conteúdo binário desconhecido'),
};

const ascii = (b, start, end) => String.fromCharCode(...b.subarray(start, end));
const starts = (b, bytes, at = 0) => bytes.every((v, i) => b[at + i] === v);

/** Procura texto ASCII nos primeiros bytes (nomes dentro do ZIP ficam em claro). */
const contains = (b, text) => ascii(b, 0, Math.min(b.length, 8192)).includes(text);

/** UTF-8 válido e sem bytes de controle binários: é texto. */
function isText(b) {
  if (!b.length) return true;
  if (b.includes(0)) return false;
  let i = 0;
  let control = 0;
  while (i < b.length) {
    const c = b[i];
    if (c < 0x80) {
      if (c < 9 || (c > 13 && c < 32)) control += 1;
      i += 1;
      continue;
    }
    const n = c >= 0xf0 && c <= 0xf4 ? 3 : c >= 0xe0 ? 2 : c >= 0xc2 ? 1 : -1;
    if (n < 0) return false;
    if (i + n >= b.length) break; // caractere cortado no fim da amostra
    for (let k = 1; k <= n; k += 1) if ((b[i + k] & 0xc0) !== 0x80) return false;
    i += n + 1;
  }
  return control / b.length < 0.01;
}

/**
 * @param {Uint8Array} b começo do arquivo
 * @param {string} [name] nome enviado, usado só para escolher entre formatos de texto
 * @returns {{ id: string, mime: string, ext: string, kind: string, label: string }}
 */
export function detectType(b, name = '') {
  const id = detectId(b, name);
  return { id, ...TYPES[id] };
}

function detectId(b, name) {
  if (starts(b, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a') return 'gif';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'webp';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WAVE') return 'wav';
  if (ascii(b, 4, 8) === 'ftyp') {
    const brand = ascii(b, 8, 12);
    if (['avif', 'avis'].includes(brand)) return 'avif';
    if (['heic', 'heix', 'mif1', 'msf1', 'heim', 'heis'].includes(brand)) return 'heic';
    if (brand === 'qt  ') return 'mov';
    if (['M4A ', 'M4B '].includes(brand)) return 'm4a';
    return 'mp4';
  }
  if (ascii(b, 0, 2) === 'BM' && b.length > 14) return 'bmp';
  if (starts(b, [0x49, 0x49, 0x2a, 0x00]) || starts(b, [0x4d, 0x4d, 0x00, 0x2a])) return 'tiff';
  if (ascii(b, 0, 5) === '%PDF-') return 'pdf';
  if (starts(b, [0x50, 0x4b, 0x03, 0x04])) {
    // ZIP: Office e OpenDocument são ZIPs com nomes conhecidos logo no começo
    if (contains(b, 'mimetypeapplication/vnd.oasis.opendocument.text')) return 'odt';
    if (contains(b, 'mimetypeapplication/vnd.oasis.opendocument.spreadsheet')) return 'ods';
    if (contains(b, 'mimetypeapplication/vnd.oasis.opendocument.presentation')) return 'odp';
    if (contains(b, 'word/')) return 'docx';
    if (contains(b, 'xl/')) return 'xlsx';
    if (contains(b, 'ppt/')) return 'pptx';
    return 'zip';
  }
  if (starts(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'ole';
  if (starts(b, [0x1f, 0x8b])) return 'gzip';
  if (starts(b, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return '7z';
  if (ascii(b, 0, 6) === 'Rar!\u001a\u0007') return 'rar';
  if (ascii(b, 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0)) return 'mp3';
  if (ascii(b, 0, 4) === 'OggS') return 'ogg';
  if (ascii(b, 0, 4) === 'fLaC') return 'flac';
  if (starts(b, [0x1a, 0x45, 0xdf, 0xa3])) return 'webm';
  if (ascii(b, 0, 2) === 'MZ') return 'exe';
  if (starts(b, [0x7f, 0x45, 0x4c, 0x46])) return 'elf';
  if ([[0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe]].some((m) => starts(b, m))) return 'macho';
  if (!isText(b)) return 'unknown';
  // texto: pode ser script, HTML ou SVG disfarçados
  const head = new TextDecoder().decode(b.subarray(0, 1024)).replace(/^﻿/, '').trimStart();
  if (head.startsWith('#!')) return 'script';
  const lower = head.toLowerCase();
  if (/^<svg[\s>]/.test(lower) || (/^<\?xml/.test(lower) && /<svg[\s>]/.test(lower))) return 'svg';
  if (/^<!doctype html|^<html|^<head|^<body|^<script|^<iframe/.test(lower)) return 'html';
  const ext = String(name).toLowerCase().split('.').pop();
  if (ext === 'csv') return 'csv';
  if (ext === 'json' && /^[[{]/.test(head)) return 'json';
  if (ext === 'md' || ext === 'markdown') return 'md';
  return 'txt';
}

/** Extensões que cada tipo aceita no nome (para avisar quando o nome não bate com o conteúdo). */
const ALIASES = { jpg: ['jpg', 'jpeg', 'jpe', 'jfif'], tif: ['tif', 'tiff'], txt: ['txt', 'log', 'text', 'ini', 'cfg'], md: ['md', 'markdown'], ole: ['doc', 'xls', 'ppt', 'msg'], mp4: ['mp4', 'm4v'], ogg: ['ogg', 'oga', 'opus'], gz: ['gz', 'tgz'], heic: ['heic', 'heif'] };
export function extensionMatches(type, name) {
  const ext = String(name).toLowerCase().includes('.') ? String(name).toLowerCase().split('.').pop() : '';
  const ok = ALIASES[type.ext] ?? ALIASES[type.id] ?? [type.ext];
  return ok.includes(ext);
}

/**
 * Nome seguro para guardar e mostrar: sem caminho, sem caracteres de controle nem reservados do
 * Windows, até 150 caracteres, preservando a extensão.
 */
export function safeName(raw) {
  let name = String(raw ?? '')
    .normalize('NFC')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `_${name}`;
  if (name.length > 150) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
    name = name.slice(0, 150 - ext.length).trimEnd() + ext;
  }
  return name;
}

/** 1536 → "1,5 KB" */
export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${v.toLocaleString('pt-BR', { maximumFractionDigits: v < 10 ? 1 : 0 })} ${units[u]}`;
}
