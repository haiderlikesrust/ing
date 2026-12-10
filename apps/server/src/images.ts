// Coin images are uploaded by the browser and kept in the database, so a coin's picture never depends
// on someone else's server staying up. The browser has already cropped and resized the picture; here we
// check it is really a PNG or JPEG of a sane size before storing it under the hash of its bytes.

import { sha3Hex } from '../../../packages/pq/src/index.ts';
import type { Db } from './db.ts';

export const MAX_IMAGE_BYTES = 400 * 1024;
const MAX_SIDE = 1024;

export interface CoinImage {
  id: string;
  mime: 'image/png' | 'image/jpeg';
  ext: 'png' | 'jpg';
  bytes: Uint8Array;
}

export class ImageError extends Error {}

function pngSize(b: Uint8Array): [number, number] | null {
  // 8-byte signature, then the IHDR chunk: length(4) "IHDR"(4) width(4) height(4)
  if (b.length < 24 || String.fromCharCode(...b.subarray(12, 16)) !== 'IHDR') return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return [v.getUint32(16), v.getUint32(20)];
}

function jpegSize(b: Uint8Array): [number, number] | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    const length = v.getUint16(i + 2);
    // SOF0..SOF15 hold the frame size, except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return [v.getUint16(i + 7), v.getUint16(i + 5)];
    i += 2 + length;
  }
  return null;
}

/** Decodes and checks an upload: base64 (or a data: URL) of a PNG or JPEG. Throws ImageError. */
export function parseImage(input: unknown): CoinImage {
  const text = typeof input === 'string' ? input : String((input as any)?.data ?? '');
  const base64 = text.replace(/^data:[a-z/+.-]+;base64,/i, '');
  if (!base64 || base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new ImageError(`Image must be a PNG or JPEG under ${MAX_IMAGE_BYTES / 1024} KB`);
  }
  const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageError(`Image must be under ${MAX_IMAGE_BYTES / 1024} KB`);

  const isPng = bytes.length > 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => bytes[i] === x);
  const isJpeg = bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!isPng && !isJpeg) throw new ImageError('Image must be a PNG or JPEG');
  const size = isPng ? pngSize(bytes) : jpegSize(bytes);
  if (!size) throw new ImageError('Image file is damaged');
  const [w, h] = size;
  if (w < 32 || h < 32 || w > MAX_SIDE || h > MAX_SIDE) throw new ImageError(`Image must be between 32 and ${MAX_SIDE} pixels on each side`);

  return { id: sha3Hex(bytes).slice(0, 32), mime: isPng ? 'image/png' : 'image/jpeg', ext: isPng ? 'png' : 'jpg', bytes };
}

export function createImages(db: Db) {
  const insert = db.prepare('INSERT OR IGNORE INTO images (id, mime, ext, bytes, size, at) VALUES (?, ?, ?, ?, ?, ?)');
  const get = db.prepare('SELECT mime, bytes FROM images WHERE id = ? AND ext = ?');
  // Pictures of launches whose create transaction was never sent are dropped after a day.
  const sweep = db.prepare(`
    DELETE FROM images WHERE at < ? AND NOT EXISTS (
      SELECT 1 FROM launches l
      WHERE l.image_url = '/api/images/' || images.id || '.' || images.ext
        AND (l.status != 'pending' OR l.create_tx IS NOT NULL OR l.created_at > ?)
    )`);

  return {
    /** Stores the image (once per distinct picture) and returns the path it is served at. */
    save(image: CoinImage): string {
      const now = Date.now();
      sweep.run(now - 86_400_000, now - 86_400_000);
      insert.run(image.id, image.mime, image.ext, image.bytes, image.bytes.length, now);
      return `/api/images/${image.id}.${image.ext}`;
    },
    load(id: string, ext: string): { mime: string; bytes: Uint8Array } | null {
      return (get.get(id, ext) as { mime: string; bytes: Uint8Array } | undefined) ?? null;
    },
  };
}
