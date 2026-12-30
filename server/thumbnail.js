/**
 * Miniatura de imagem com o sharp (libvips): gira pela orientação EXIF, cabe em 480×480 sem
 * aumentar e sai em WebP. Recusa imagens gigantes (bomba de descompressão) e devolve as medidas
 * reais da foto já na orientação certa.
 */
let sharp = null;
try {
  sharp = (await import('sharp')).default;
} catch {
  sharp = null; // sem o sharp instalado, os arquivos funcionam e só ficam sem miniatura
}

export const thumbnailsAvailable = () => sharp !== null;

/** @returns {Promise<{ width: number, height: number }|null>} */
export async function makeThumbnail(input, output, { size = 480, maxPixels = 50_000_000 } = {}) {
  if (!sharp) return null;
  const image = sharp(input, { limitInputPixels: maxPixels, animated: false, failOn: 'error' });
  const meta = await image.metadata();
  const turned = (meta.orientation ?? 1) >= 5;
  await image.rotate().resize(size, size, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(output);
  return { width: turned ? meta.height : meta.width, height: turned ? meta.width : meta.height };
}
