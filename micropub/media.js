/**
 * Photo uploads: checks a photo, removes its metadata, makes every size the
 * site uses and stores them in R2. _config/photos.js describes the files.
 */

import { fullUrl, MEDIA_URL, smallerWidths } from '../_config/photos.js';

export const MAX_UPLOAD_BYTES = 20 * 1000 * 1000; // the most Cloudflare Images takes
export const LONG_EDGE = 2400;
const MAX_FULL_BYTES = 2_000_000; // the most Bluesky takes

/** The upload isn't a photo we can use. The message is for the person posting. */
export class BadPhoto extends Error {}

/** Stores a photo and returns its address. */
export async function storePhoto(file, env) {
  const upload = await file.arrayBuffer();
  // Named after its contents, so sending one twice stores it once.
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', upload));
  const id = digest.slice(0, 10).toHex();
  if (await env.MEDIA.head(`${id}/full.jpg`)) return fullUrl(id);

  const { width: usable } = await env.IMAGES.info(stream(upload)).catch(() => ({}));
  if (!usable) throw new BadPhoto('That file is not a photo that can be read');

  const full = await makeFull(upload, env);
  const { width, height } = await env.IMAGES.info(stream(full));
  await Promise.all(
    smallerWidths(width).map(async (w) => {
      const smaller = await resize(full, { width: w }, { format: 'image/webp', quality: 80 }, env);
      await store(`${id}/${w}.webp`, smaller, 'image/webp', env);
    }),
  );
  // Last, so that if it is there, so are the others.
  await store(`${id}/full.jpg`, full, 'image/jpeg', env, { width: String(width), height: String(height) });
  return fullUrl(id);
}

/** What a post records about a stored photo, or null if it isn't one of ours. */
export async function findPhoto(url, env) {
  const id = url.startsWith(MEDIA_URL) && url.slice(MEDIA_URL.length).match(/^([0-9a-f]{20})\/full\.jpg$/)?.[1];
  const stored = id && (await env.MEDIA.head(`${id}/full.jpg`));
  if (!stored) return null;
  const { width, height } = stored.customMetadata;
  return { id, width: Number(width), height: Number(height) };
}

async function makeFull(upload, env) {
  for (const quality of [85, 75, 60, 40]) {
    const size = { width: LONG_EDGE, height: LONG_EDGE, fit: 'scale-down' };
    const full = stripMetadata(await resize(upload, size, { format: 'image/jpeg', quality }, env));
    if (full.byteLength <= MAX_FULL_BYTES) return full;
  }
  throw new BadPhoto('That photo is too detailed to store');
}

async function resize(bytes, size, output, env) {
  const result = await env.IMAGES.input(stream(bytes)).transform(size).output(output);
  return new Uint8Array(await result.response().arrayBuffer());
}

function store(key, bytes, contentType, env, customMetadata) {
  return env.MEDIA.put(key, bytes, {
    httpMetadata: { contentType, cacheControl: 'public, max-age=31536000, immutable' },
    customMetadata,
  });
}

const stream = (bytes) => new Blob([bytes]).stream();

/**
 * Removes everything from a JPEG that isn't needed to show it: where and when
 * it was taken, the camera, captions, thumbnails. Resizing should have done so
 * already. A location in a public file can't be taken back, so make sure.
 */
export function stripMetadata(jpeg) {
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  if (view.getUint16(0) !== 0xffd8) throw new Error('Not a JPEG');

  const kept = [jpeg.subarray(0, 2)];
  let at = 2;
  while (view.getUint16(at) !== 0xffda) { // the image itself follows
    const marker = view.getUint16(at);
    if (marker < 0xffc0) throw new Error('Damaged JPEG');
    const end = at + 2 + view.getUint16(at + 2);
    const isColourProfile =
      marker === 0xffe2 && new TextDecoder().decode(jpeg.subarray(at + 4, at + 15)) === 'ICC_PROFILE';
    // FFE0–FFEF hold metadata and FFFE comments. JFIF (E0) and Adobe (EE) say
    // how to read the colours.
    const isMetadata = (marker >= 0xffe0 && marker <= 0xffef) || marker === 0xfffe;
    if (!isMetadata || isColourProfile || marker === 0xffe0 || marker === 0xffee) kept.push(jpeg.subarray(at, end));
    at = end;
  }
  kept.push(jpeg.subarray(at));

  const out = new Uint8Array(kept.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of kept) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
