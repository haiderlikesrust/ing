// Turns whatever picture the creator picks into what the server stores: a square of at most 512 px,
// as a PNG (keeps transparency) or, when that would be too heavy, a JPEG. Runs entirely in the browser.

export const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const SIDE = 512;
const MAX_BYTES = 400 * 1024; // the server's limit

export interface PreparedImage {
  /** base64 of the file to upload */
  data: string;
  /** data: URL for showing it on the page */
  preview: string;
  bytes: number;
  type: 'image/png' | 'image/jpeg';
  side: number;
}

const toBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('This browser could not save the image'))), type, quality));

const toDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('Could not read the image'));
    r.readAsDataURL(blob);
  });

export async function prepareCoinImage(file: File): Promise<PreparedImage> {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error('Choose a PNG, JPG, WebP or GIF image.');
  if (file.size > MAX_SOURCE_BYTES) throw new Error('That image is over 10 MB. Choose a smaller one.');

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('That file could not be opened as an image.');
  }
  const shorter = Math.min(bitmap.width, bitmap.height);
  if (shorter < 64) throw new Error('That image is too small. Use one at least 64 pixels wide and tall.');

  // Centre-crop to a square, then scale down (never up).
  const side = Math.min(SIDE, shorter);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = side;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser could not process the image');
  ctx.imageSmoothingQuality = 'high';
  const draw = () => ctx.drawImage(bitmap, (bitmap.width - shorter) / 2, (bitmap.height - shorter) / 2, shorter, shorter, 0, 0, side, side);
  draw();

  let blob = file.type === 'image/jpeg' ? null : await toBlob(canvas, 'image/png');
  if (!blob || blob.size > MAX_BYTES) {
    // JPEG has no transparency: put the picture on the site's dark background first.
    ctx.fillStyle = '#0c0c0e';
    ctx.fillRect(0, 0, side, side);
    draw();
    for (const quality of [0.9, 0.8, 0.65]) {
      blob = await toBlob(canvas, 'image/jpeg', quality);
      if (blob.size <= MAX_BYTES) break;
    }
  }
  bitmap.close();
  if (!blob || blob.size > MAX_BYTES) throw new Error('That image is too detailed to store. Try a simpler one.');

  const preview = await toDataUrl(blob);
  return { data: preview.slice(preview.indexOf(',') + 1), preview, bytes: blob.size, type: blob.type as PreparedImage['type'], side };
}
