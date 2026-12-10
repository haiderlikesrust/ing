// Coin pictures and links: what the server accepts, what it refuses, and that a stored picture comes
// back byte for byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../apps/server/src/db.ts';
import { createImages, MAX_IMAGE_BYTES, parseImage } from '../apps/server/src/images.ts';
import { normalizeTwitter, normalizeWebsite } from '../packages/coin/src/links.ts';

/** A real, valid PNG of one colour. */
export function png(width: number, height: number, rgb = [226, 196, 141]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from(rgb))]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

/** The smallest thing that looks like a JPEG to a header parser: SOI, APP0, a SOF0 frame header. */
function jpegHeader(width: number, height: number): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0, 0, 0, 0, 0x01, 0x01, 0x11, 0x00]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]), sof, Buffer.from([0xff, 0xd9])]);
}

test('images: a PNG or JPEG is accepted, as base64 or a data URL', () => {
  const file = png(512, 512);
  const a = parseImage({ type: 'image/png', data: file.toString('base64') });
  assert.equal(a.mime, 'image/png');
  assert.equal(a.ext, 'png');
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.deepEqual(Buffer.from(a.bytes), file);
  assert.equal(parseImage(`data:image/png;base64,${file.toString('base64')}`).id, a.id, 'same bytes, same id');

  const j = parseImage({ data: jpegHeader(400, 400).toString('base64') });
  assert.equal(j.mime, 'image/jpeg');
  assert.equal(j.ext, 'jpg');
});

test('images: everything else is refused', () => {
  const b64 = (b: Buffer) => ({ data: b.toString('base64') });
  assert.throws(() => parseImage(undefined), /PNG or JPEG/);
  assert.throws(() => parseImage({ data: '' }), /PNG or JPEG/);
  assert.throws(() => parseImage({ data: 'not base64 !!' }), /PNG or JPEG/);
  assert.throws(() => parseImage(b64(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))), /PNG or JPEG/);
  assert.throws(() => parseImage(b64(Buffer.from('GIF89a' + 'x'.repeat(64)))), /PNG or JPEG/);
  assert.throws(() => parseImage(b64(Buffer.from('<!doctype html><html></html>'))), /PNG or JPEG/);
  // claims to be a PNG but the type is taken from the bytes, not from what the browser says
  assert.throws(() => parseImage({ type: 'image/png', data: Buffer.from('MZ' + '\0'.repeat(64)).toString('base64') }), /PNG or JPEG/);
  assert.throws(() => parseImage(b64(png(8, 8))), /between 32 and 1024/);
  assert.throws(() => parseImage(b64(png(2048, 64))), /between 32 and 1024/);
  assert.throws(() => parseImage(b64(jpegHeader(5000, 5000))), /between 32 and 1024/);
  assert.throws(() => parseImage(b64(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]))), /damaged/);
  assert.throws(() => parseImage(b64(Buffer.concat([png(64, 64), Buffer.alloc(MAX_IMAGE_BYTES)]))), /under 400 KB/);
});

test('images: stored in the database and returned byte for byte; unused ones are swept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ingot-img-'));
  const db = openDb(join(dir, 't.db'));
  try {
    const images = createImages(db);
    const image = parseImage({ data: png(128, 128).toString('base64') });
    const path = images.save(image);
    assert.equal(path, `/api/images/${image.id}.png`);
    assert.equal(images.save(image), path, 'saving the same picture twice is fine');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM images').get() as any).n, 1);

    const back = images.load(image.id, 'png')!;
    assert.equal(back.mime, 'image/png');
    assert.deepEqual(Buffer.from(back.bytes), Buffer.from(image.bytes));
    assert.equal(images.load(image.id, 'jpg'), null, 'the extension must match the stored type');
    assert.equal(images.load('0'.repeat(32), 'png'), null);

    // Two days old and no launch uses it: the next save removes it.
    const old = Date.now() - 2 * 86_400_000;
    db.prepare('UPDATE images SET at = ?').run(old);
    const other = parseImage({ data: png(128, 128, [10, 20, 30]).toString('base64') });
    images.save(other);
    assert.equal(images.load(image.id, 'png'), null);
    assert.ok(images.load(other.id, 'png'));

    // An old picture that a sent launch uses is kept.
    db.prepare('UPDATE images SET at = ?').run(old);
    db.prepare(
      "INSERT INTO launches (id, mint, name, symbol, image_url, quote_mint, creator_fee_bps, status, epoch_seconds, emission_bps, epoch_started, create_tx, created_at) VALUES ('a', 'm', 'A', 'AA', ?, 'q', 100, 'pending', 60, 200, 0, 'sig', ?)",
    ).run(`/api/images/${other.id}.png`, old);
    images.save(image);
    assert.ok(images.load(other.id, 'png'));

    // The new columns exist and default to empty.
    const row = db.prepare("SELECT website, twitter FROM launches WHERE id = 'a'").get() as any;
    assert.deepEqual({ ...row }, { website: '', twitter: '' });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('links: website', () => {
  assert.equal(normalizeWebsite(''), '');
  assert.equal(normalizeWebsite('  '), '');
  assert.equal(normalizeWebsite('example.com'), 'https://example.com/');
  assert.equal(normalizeWebsite('https://example.com/coin?x=1'), 'https://example.com/coin?x=1');
  assert.equal(normalizeWebsite(' https://Sub.Example.io '), 'https://sub.example.io/');
  for (const bad of ['http://example.com', 'javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com', 'https://user:pw@example.com', 'https://localhost', 'https://127.0.0.1', 'https://exa mple.com', 'https://example.com/"><script>', 'not a site', 'https://' + 'a'.repeat(250) + '.com']) {
    assert.throws(() => normalizeWebsite(bad), Error, bad);
  }
});

test('links: twitter', () => {
  assert.equal(normalizeTwitter(''), '');
  for (const ok of ['ingot_one', '@ingot_one', 'https://x.com/ingot_one', 'https://twitter.com/ingot_one/', 'x.com/@ingot_one', 'https://www.twitter.com/ingot_one?s=20', 'https://mobile.twitter.com/ingot_one']) {
    assert.equal(normalizeTwitter(ok), 'ingot_one', ok);
  }
  for (const bad of ['has space', 'waytoolonghandle_123', 'https://x.com/a/status/1', 'https://evil.com/ingot_one', 'name<script>', '@@x', 'javascript:alert(1)']) {
    assert.throws(() => normalizeTwitter(bad), Error, bad);
  }
});
