import { describe, expect, it } from 'vitest';
import { contentDisposition, parseRange } from '../server/app.js';
import { detectType, extensionMatches, formatBytes, safeName } from '../server/shared/filetype.js';

const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...Buffer.from(p, 'latin1')] : p)));
const id = (b, name) => detectType(b, name).id;

describe('tipo pelo conteúdo', () => {
  it('imagens, PDF, áudio e vídeo pelos primeiros bytes', () => {
    expect(id(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(id(bytes([0x89], 'PNG\r\n', [0x1a, 0x0a]))).toBe('png');
    expect(id(bytes('GIF89a'))).toBe('gif');
    expect(id(bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '))).toBe('webp');
    expect(id(bytes([0, 0, 0, 0x1c], 'ftypheic'))).toBe('heic');
    expect(id(bytes([0, 0, 0, 0x18], 'ftypisom'))).toBe('mp4');
    expect(id(bytes('%PDF-1.7\n'))).toBe('pdf');
    expect(id(bytes('ID3', [4, 0]))).toBe('mp3');
    expect(id(bytes([0x1a, 0x45, 0xdf, 0xa3]))).toBe('webm');
  });

  it('ZIP: Word, Excel, PowerPoint e OpenDocument pelos nomes internos', () => {
    const zip = (inner) => bytes([0x50, 0x4b, 0x03, 0x04], [20, 0, 0, 0, 8, 0], inner);
    expect(id(zip('[Content_Types].xml...word/document.xml'))).toBe('docx');
    expect(id(zip('[Content_Types].xml...xl/workbook.xml'))).toBe('xlsx');
    expect(id(zip('ppt/slides/slide1.xml'))).toBe('pptx');
    expect(id(zip('mimetypeapplication/vnd.oasis.opendocument.text'))).toBe('odt');
    expect(id(zip('fotos/praia.jpg'))).toBe('zip');
  });

  it('o que roda código é reconhecido mesmo com outro nome', () => {
    expect(detectType(bytes('MZ', [0x90, 0]), 'boleto.pdf')).toMatchObject({ id: 'exe', kind: 'executable' });
    expect(id(bytes([0x7f], 'ELF'))).toBe('elf');
    expect(id(bytes('#!/bin/sh\nrm -rf ~'), 'notas.txt')).toBe('script');
    expect(id(new Uint8Array(Buffer.from('\uFEFF  <!DOCTYPE html><script>alert(1)</script>', 'utf8')), 'leia.txt')).toBe('html'); // com BOM e espaços
    expect(id(bytes('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'logo.svg')).toBe('svg');
  });

  it('texto: UTF-8 válido sem bytes binários; CSV, JSON e Markdown pelo nome', () => {
    const utf8 = (s) => new Uint8Array(Buffer.from(s, 'utf8'));
    expect(id(utf8('nome;cidade\nJoão;São Paulo\n'), 'clientes.csv')).toBe('csv');
    expect(id(utf8('{"ok": true}'), 'dados.json')).toBe('json');
    expect(id(utf8('não é json'), 'dados.json')).toBe('txt');
    expect(id(utf8('# Título'), 'LEIA.md')).toBe('md');
    expect(id(bytes([0x41, 0x00, 0x42]), 'a.txt')).toBe('unknown'); // byte nulo: binário
    expect(id(bytes([0xc3, 0x28]), 'a.txt')).toBe('unknown'); // UTF-8 inválido
    expect(id(utf8('termina no meio: ã').subarray(0, 17), 'a.txt')).toBe('txt'); // corte no fim da amostra
  });

  it('extensão confere com o conteúdo (com apelidos)', () => {
    const jpeg = detectType(bytes([0xff, 0xd8, 0xff]));
    expect(extensionMatches(jpeg, 'foto.JPEG')).toBe(true);
    expect(extensionMatches(jpeg, 'foto.png')).toBe(false);
    expect(extensionMatches(jpeg, 'sem-extensao')).toBe(false);
    expect(extensionMatches(detectType(bytes([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])), 'antigo.xls')).toBe(true);
  });
});

describe('nomes, tamanhos e downloads', () => {
  it('nome seguro: sem caminho, sem caracteres proibidos no Windows, curto', () => {
    expect(safeName('../../etc/passwd')).toBe('passwd');
    expect(safeName('C:\\Users\\ana\\Relatório: 2026?.pdf')).toBe('Relatório 2026.pdf');
    expect(safeName('  ..oculto.txt.  ')).toBe('oculto.txt');
    expect(safeName('CON.txt')).toBe('_CON.txt');
    const long = safeName(`${'a'.repeat(200)}.docx`);
    expect(long).toHaveLength(150);
    expect(long.endsWith('.docx')).toBe(true);
  });

  it('tamanho legível', () => {
    expect([1000, 1536, 5 * 1024 * 1024, 1.25 * 1024 ** 3].map(formatBytes)).toEqual(['1000 B', '1,5 KB', '5 MB', '1,3 GB']);
  });

  it('Content-Disposition com acentos e aspas', () => {
    expect(contentDisposition('Relatório "final".pdf', false)).toBe(`attachment; filename="Relatorio _final_.pdf"; filename*=UTF-8''Relat%C3%B3rio%20%22final%22.pdf`);
    expect(contentDisposition('a.png', true)).toMatch(/^inline;/);
  });

  it('faixas (Range) para vídeo e retomada de download', () => {
    expect(parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=900-', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=0-5000', 1000)).toEqual({ start: 0, end: 999 });
    expect(parseRange('bytes=2000-', 1000)).toBe('unsatisfiable');
    expect(parseRange('bytes=0-1,5-6', 1000)).toBeNull();
  });
});
