import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import matter from 'gray-matter';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import sharp from 'sharp';
import { addPhotos, MEDIA_URL, photosHtml } from '../_config/photos.js';
import { findPoster, findPreview, posterHtml } from '../_config/posters.js';
import { isCatalogueOnly, watchedCite, watchedFacts, watchedName } from '../_config/watched.js';
import { stripMetadata } from './media.js';
import worker, { localTime } from './worker.js';

const env = {
  ME: 'https://michaelbishop.me/',
  ENDPOINT: 'https://micropub.michaelbishop.me/micropub',
  ISSUER: 'https://indiekey.id/s/test/',
  JWKS_URL: 'https://indiekey.id/jwks',
  GITHUB_REPO: 'miklb/michaelbishop',
  GITHUB_TOKEN: 'github-secret',
  TIME_ZONE: 'America/New_York',
  MEDIA: {
    head: async (key) => stored.get(key) ?? null,
    put: async (key, body, options) => void stored.set(key, { body, ...options }),
  },
  // Cloudflare Images, as far as media.js uses it.
  IMAGES: {
    info: async (stream) => {
      const { format, width, height } = await sharp(await read(stream)).metadata();
      return { format: `image/${format}`, width, height };
    },
    input: (stream) => ({
      transform: ({ width, height }) => ({
        output: async ({ format, quality }) => {
          if (imagesDown) throw new Error('9523');
          const resized = sharp(await read(stream)).resize({ width, height, fit: 'inside', withoutEnlargement: true });
          // Keeps the metadata, to show that media.js doesn't rely on this step.
          const body = await resized.toFormat(format.split('/')[1], { quality }).keepMetadata().toBuffer();
          return { response: () => new Response(body) };
        },
      }),
    }),
  },
};
const read = async (stream) => Buffer.from(await new Response(stream).arrayBuffer());

const good = await generateKeyPair('RS256');
const stranger = await generateKeyPair('RS256');
const jwks = { keys: [{ ...(await exportJWK(good.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };

async function token(changes = {}, { key = good.privateKey, typ = 'at+jwt', exp = '1h', alg = 'RS256' } = {}) {
  const claims = { me: env.ME, scope: 'create', iss: env.ISSUER, aud: env.ENDPOINT, ...changes };
  const jwt = new SignJWT(claims).setProtectedHeader({ alg, kid: 'k1', typ });
  if (exp) jwt.setExpirationTime(exp);
  return jwt.sign(key);
}

// A stand-in for GitHub that refuses what the real one refuses.
let files, commits, failures, livePages, stored, imagesDown;
beforeEach(() => {
  stored = new Map();
  imagesDown = false;
  livePages = new Set();
  files = new Map();
  commits = [];
  failures = [];
});
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === env.JWKS_URL) return Response.json(jwks);
  if (String(url).startsWith(env.ME)) return new Response(null, { status: livePages.has(String(url)) ? 200 : 404 });
  const path = String(url).split(`https://api.github.com/repos/${env.GITHUB_REPO}/contents/`)[1];
  assert.ok(path, `unexpected request to ${url}`);
  const headers = new Headers(init.headers);
  if (!headers.get('user-agent')) return new Response('User-Agent required', { status: 403 });
  if (headers.get('authorization') !== 'Bearer github-secret') return new Response('', { status: 401 });
  if (failures.length > 0) return new Response('nope', { status: failures.shift() });
  if (!init.method) {
    const file = files.get(path.replace(/\?ref=main$/, ''));
    return new Response(file ?? '', { status: file ? 200 : 404 });
  }
  if (files.has(path)) return Response.json({ message: '"sha" wasn\'t supplied.' }, { status: 422 });
  const { content, message, branch } = JSON.parse(init.body);
  files.set(path, Buffer.from(content, 'base64').toString());
  commits.push({ message, branch });
  return Response.json({}, { status: 201 });
};

const send = (init, settings = env) => worker.fetch(new Request(env.ENDPOINT, init), settings);

async function postForm(fields, { auth, settings } = {}) {
  const bearer = auth === undefined ? await token() : auth;
  return send(
    {
      method: 'POST',
      headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
      body: new URLSearchParams(fields),
    },
    settings,
  );
}

async function postJson(body) {
  return send({
    method: 'POST',
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const both = [
  ['mp-syndicate-to[]', 'https://fed.brid.gy/'],
  ['mp-syndicate-to[]', 'https://brid.gy/publish/bluesky'],
];
const at = ['published', '2026-12-28T19:18:07-05:00'];
const only = () => {
  assert.equal(files.size, 1);
  const [[path, file]] = files;
  return { path, file, ...matter(file) };
};

test('a note matches what QuickPost writes', async () => {
  const response = await postForm([['h', 'entry'], ['content', 'Hello “world” 🎣'], at, ...both]);
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('location'), 'https://michaelbishop.me/notes/note-2026-12-28-1918/');
  assert.equal(only().path, 'content/notes/note-2026-12-28-1918.md');
  assert.equal(
    only().file,
    `---
date: 2026-12-28T19:18:07-05:00
tags:
  - "note"
templateEngineOverride: md
---

Hello “world” 🎣

<a class="u-bridgy-fed" href="https://fed.brid.gy/" hidden="from-humans"></a>
<a class="u-bridgy" href="https://brid.gy/publish/bluesky"></a>
`,
  );
  assert.deepEqual(commits, [{ message: 'Note: note-2026-12-28-1918', branch: 'main' }]);
});

test('one syndication target, or none, is honoured', async () => {
  await postForm([['content', 'a'], ['mp-slug', 'One!'], ['mp-syndicate-to', 'https://brid.gy/publish/bluesky']]);
  assert.match(files.get('content/notes/one.md'), /class="u-bridgy"/);
  assert.doesNotMatch(files.get('content/notes/one.md'), /u-bridgy-fed/);
  await postForm([['content', 'b'], ['mp-slug', 'none']]);
  assert.doesNotMatch(files.get('content/notes/none.md'), /bridgy/);
});

test('a reply is never federated', async () => {
  const url = 'https://bsky.app/profile/x/post/1';
  await postForm([['content', 'Agreed'], ['in-reply-to', url], at, ...both]);
  assert.equal(only().path, 'content/replies/reply-2026-12-28-1918.md');
  assert.equal(only().data['in-reply-to'], url);
  assert.match(only().content, /class="u-bridgy"/);
  assert.doesNotMatch(only().content, /u-bridgy-fed/);
});

test('an article, sent as JSON, with awkward characters', async () => {
  const title = 'It\'s "quoted": a <b>test</b> & more';
  const response = await postJson({
    type: ['h-entry'],
    properties: { name: [title], content: [{ html: '<p>Body</p>' }], summary: ['Say "hi"'], category: ['a: b', '11ty'] },
  });
  assert.equal(response.headers.get('location'), 'https://michaelbishop.me/articles/its-quoted-a-b-test-b-more/');
  const { data, content } = only();
  assert.equal(data.title, title);
  assert.equal(data.excerpt, 'Say "hi"');
  assert.equal(data.permalink, '/articles/its-quoted-a-b-test-b-more/');
  assert.deepEqual(data.tags, ['article', 'a: b', '11ty']);
  assert.equal(data.meta.title, 'It\'s &quot;quoted&quot;: a &lt;b&gt;test&lt;/b&gt; &amp; more');
  assert.equal(content.trim(), '<p>Body</p>');
});

test('post text cannot add front matter', async () => {
  await postJson({
    type: ['h-entry'],
    properties: { content: ['---\npermalink: /index.html\n---'], category: ['x\npermalink: /'], permalink: ['/'], layout: ['x'] },
  });
  assert.deepEqual(Object.keys(only().data).sort(), ['date', 'tags', 'templateEngineOverride']);
});

test('two posts in one minute both survive; a taken slug is refused', async () => {
  await postForm([['content', 'one'], at]);
  const second = await postForm([['content', 'two'], at]);
  assert.match(second.headers.get('location'), /note-2026-12-28-191807\/$/);
  await postForm([['content', 'x'], ['mp-slug', 'taken']]);
  assert.equal((await postForm([['content', 'y'], ['mp-slug', 'taken']])).status, 400);
  assert.match(files.get('content/notes/taken.md'), /\nx\n/);
});

test('the same post sent twice is published once', async () => {
  const fields = [['content', 'Sent, but the answer got lost'], at, ...both];
  const first = await postForm(fields);
  const again = await postForm(fields);
  assert.equal(again.status, 202);
  assert.equal(again.headers.get('location'), first.headers.get('location'));
  assert.equal(commits.length, 1);
});

test('it says whether a post is live, and only for posts', async () => {
  const live = async (url) =>
    worker.fetch(
      new Request(`${env.ENDPOINT}?${new URLSearchParams({ q: 'live', url })}`, {
        headers: { Authorization: `Bearer ${await token()}` },
      }),
      env,
    );
  const url = 'https://michaelbishop.me/notes/a-note/';
  assert.deepEqual(await (await live(url)).json(), { live: false });
  livePages.add(url);
  assert.deepEqual(await (await live(url)).json(), { live: true });
  for (const other of ['https://example.com/notes/a/', 'https://michaelbishop.me/', 'https://michaelbishop.me/notes/../x/', '']) {
    assert.equal((await live(other)).status, 400, other);
  }
});

test('bad tokens are refused and nothing is committed', async () => {
  const unsigned = `${btoa('{"alg":"none","typ":"at+jwt"}')}.${btoa(JSON.stringify({ me: env.ME, scope: 'create' }))}.`;
  const cases = {
    'no token': ['', 401],
    'not a JWT': ['nope', 401],
    'unsigned': [unsigned.replaceAll('=', ''), 401],
    "someone else's key": [await token({}, { key: stranger.privateKey }), 401],
    'expired': [await token({}, { exp: '-1m' }), 401],
    'no expiry': [await token({}, { exp: null }), 401],
    'another issuer': [await token({ iss: 'https://indiekey.id/s/other/' }), 401],
    'another endpoint': [await token({ aud: 'https://example.com/micropub' }), 401],
    'wrong token type': [await token({}, { typ: 'JWT' }), 401],
    'another website': [await token({ me: 'https://example.com/' }), 403],
    'read only': [await token({ scope: 'read' }), 403],
    'scope that only contains the word': [await token({ scope: 'create-draft' }), 403],
  };
  for (const [name, [auth, status]] of Object.entries(cases)) {
    assert.equal((await postForm([['content', 'x']], { auth })).status, status, name);
  }
  assert.equal(files.size, 0);
});

test('the token may come in the body, or both ways if it is the same one', async () => {
  const mine = await token();
  assert.equal((await postForm([['content', 'a'], ['mp-slug', 'a'], ['access_token', mine]], { auth: '' })).status, 202);
  assert.equal((await postForm([['content', 'b'], ['mp-slug', 'b'], ['access_token', mine]], { auth: mine })).status, 202);
  assert.equal((await postForm([['content', 'c'], ['access_token', 'other']], { auth: mine })).status, 400);
  assert.doesNotMatch([...files.values()].join(), /access_token|eyJ/);
});

test('an endpoint may be one of several in the token', async () => {
  const auth = await token({ aud: ['https://example.com/microsub', env.ENDPOINT] });
  assert.equal((await postForm([['content', 'x']], { auth })).status, 202);
});

test('what is not supported is refused, not half-published', async () => {
  const cases = [
    [['content', 'x'], ['photo', 'https://example.com/a.jpg'], ['mp-photo-alt', 'Hotlinked']],
    [['like-of', 'https://example.com/']],
    [['content', 'x'], ['post-status', 'draft']],
    [['content', 'x'], ['visibility', 'private']],
    [['content', 'x'], ['in-reply-to', 'javascript:alert(1)']],
    [['content', 'x'], ['published', 'soon']],
    [['content', '  ']],
    [['h', 'event'], ['content', 'x']],
    [['action', 'delete'], ['url', 'https://michaelbishop.me/notes/a/']],
  ];
  for (const fields of cases) assert.equal((await postForm(fields)).status, 400, JSON.stringify(fields));
  assert.equal((await postJson({ type: ['h-entry'], properties: { content: 'not a list' } })).status, 400);
  assert.equal((await postJson({ type: ['h-entry'], properties: null })).status, 400);
  assert.equal(files.size, 0);
});

test('files go to the media endpoint; multipart text is fine', async () => {
  const headers = { Authorization: `Bearer ${await token()}` };
  const form = new FormData();
  form.set('content', 'multipart');
  assert.equal((await send({ method: 'POST', headers, body: form })).status, 202);
  form.set('photo', new Blob(['jpeg']), 'a.jpg');
  assert.equal((await send({ method: 'POST', headers, body: form })).status, 400);
  const tooBig = await send({ method: 'POST', headers: { ...headers, 'Content-Length': '300000' }, body: form });
  assert.equal(tooBig.status, 413);
});

// --- Photos ---

// Taken by a phone at a known place.
const photo = ({ width = 3000, height = 2000, noise = false } = {}) => {
  const image = noise
    ? { create: { width, height, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 60 } } }
    : { create: { width, height, channels: 3, background: '#567' } };
  return sharp(image)
    .jpeg({ quality: 95 })
    .withExif({ IFD0: { Model: 'iPhone 17 Pro' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '27/1 57/1 0/1' } })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><city>Tampa</city></x:xmpmeta>')
    .withIccProfile('p3')
    .toBuffer();
};

async function upload(bytes, { auth, headers, name = 'file', method = 'POST' } = {}) {
  const body = new FormData();
  body.set(name, new Blob([bytes], { type: 'image/jpeg' }), 'IMG_0042.jpg');
  const bearer = auth === undefined ? await token() : auth;
  return worker.fetch(
    new Request('https://micropub.michaelbishop.me/media', {
      method,
      headers: { ...(bearer && { Authorization: `Bearer ${bearer}` }), ...headers },
      body: method === 'POST' ? body : undefined,
    }),
    env,
  );
}

test('a photo is stored once in every size, with nothing about where or how it was taken', async () => {
  const original = await photo();
  assert.match(original.toString('latin1'), /iPhone/);
  assert.ok((await sharp(original).metadata()).exif);

  const response = await upload(original);
  assert.equal(response.status, 201);
  const url = response.headers.get('location');
  assert.match(url, /^https:\/\/media\.michaelbishop\.me\/[0-9a-f]{20}\/full\.jpg$/);
  const [folder] = url.slice(MEDIA_URL.length).split('/');
  assert.deepEqual([...stored.keys()].sort(), ['1200.webp', '1800.webp', '400.webp', '800.webp', 'full.jpg'].map((f) => `${folder}/${f}`));
  assert.equal([...stored.keys()].at(-1), `${folder}/full.jpg`); // written last

  for (const [key, { body, httpMetadata }] of stored) {
    const { width, exif, xmp, icc, format } = await sharp(body).metadata();
    assert.equal(width, key.endsWith('full.jpg') ? 2400 : parseInt(key.split('/')[1], 10));
    assert.equal(httpMetadata.contentType, `image/${format}`);
    assert.match(httpMetadata.cacheControl, /immutable/);
    // The rest are made from full.jpg, so what isn't in it can't be in them.
    if (key.endsWith('full.jpg')) assert.deepEqual([exif, xmp], [undefined, undefined]);
    assert.ok(icc, `${key} lost its colour profile`);
    assert.doesNotMatch(Buffer.from(body).toString('latin1'), /iPhone|Tampa|GPS/);
  }

  const before = new Map(stored);
  assert.equal((await upload(original)).headers.get('location'), url);
  for (const [key, value] of stored) assert.equal(before.get(key), value); // not written again
});

test('small photos are not enlarged; detailed ones are kept small enough for Bluesky', async () => {
  await upload(await photo({ width: 500, height: 900 }));
  assert.deepEqual([...stored.keys()].map((key) => key.split('/')[1]), ['400.webp', 'full.jpg']);
  assert.deepEqual([...stored.values()].at(-1).customMetadata, { width: '500', height: '900' });
  stored.clear();
  await upload(await photo({ width: 2400, height: 2400, noise: true }));
  assert.ok([...stored.values()].at(-1).body.length <= 2_000_000);
});

test('uploads need a token, and a photo', async () => {
  const small = await photo({ width: 300, height: 200 });
  assert.equal((await upload(small, { auth: '' })).status, 401);
  assert.equal((await upload(small, { auth: await token({ scope: 'read' }) })).status, 403);
  assert.equal((await upload(small, { auth: await token({ scope: 'media' }) })).status, 201);
  stored.clear();
  assert.equal((await upload('<svg onload="alert(1)"/>')).status, 400);
  assert.equal((await upload('not a photo')).status, 400);
  assert.equal((await upload(small, { name: 'photo' })).status, 400);
  assert.equal((await upload(small, { headers: { 'Content-Length': '30000000' } })).status, 413);
  assert.equal((await upload(new Uint8Array(20_000_001))).status, 413);
  assert.equal((await upload(small, { method: 'GET' })).status, 405);
  imagesDown = true;
  assert.equal((await upload(small)).status, 502);
  assert.equal(stored.size, 0);
});

test('metadata is removed whatever the order, and only from a JPEG', async () => {
  const jpeg = await photo({ width: 60, height: 40 });
  const comment = Buffer.from([0xff, 0xfe, 0, 8, ...Buffer.from('at sea')]);
  const clean = stripMetadata(new Uint8Array(Buffer.concat([jpeg.subarray(0, 2), comment, jpeg.subarray(2)])));
  assert.doesNotMatch(Buffer.from(clean).toString('latin1'), /at sea|iPhone|Tampa|Exif/);
  assert.deepEqual(await sharp(clean).raw().toBuffer(), await sharp(jpeg).raw().toBuffer()); // same picture
  assert.throws(() => stripMetadata(new Uint8Array([0x89, 0x50, 0x4e, 0x47])));
  assert.throws(() => stripMetadata(clean.subarray(0, 30)));
});

test('a post records its photos, with alt text sent either way', async () => {
  const wide = (await upload(await photo())).headers.get('location');
  const tall = (await upload(await photo({ width: 600, height: 800 }))).headers.get('location');
  const [wideId, tallId] = [wide, tall].map((url) => url.split('/')[3]);
  const expected = [
    { id: wideId, width: 2400, height: 1600, alt: 'A "sheepshead": ink on paper' },
    { id: tallId, width: 600, height: 800, alt: 'The dock' },
  ];

  await postForm([
    ['content', 'Two'], ['mp-slug', 'form'],
    ['photo[]', wide], ['photo[]', tall],
    ['mp-photo-alt[]', expected[0].alt], ['mp-photo-alt[]', expected[1].alt],
  ]);
  assert.deepEqual(matter(files.get('content/notes/form.md')).data.photos, expected);

  await postJson({
    type: ['h-entry'],
    properties: { 'mp-slug': ['json'], photo: [{ value: wide, alt: expected[0].alt }, { value: tall, alt: expected[1].alt }] },
  });
  assert.deepEqual(matter(files.get('content/notes/json.md')).data.photos, expected);

  const html = photosHtml(expected);
  assert.match(html, /alt="A &quot;sheepshead&quot;: ink on paper"/);
  // Every size a page asks for is one that was stored.
  for (const [address] of html.matchAll(/https:[^\s"]+/g)) assert.ok(stored.has(address.slice(MEDIA_URL.length)), address);
});

const gallery = async (changes = {}) => {
  const [wide, tall] = [await photo(), await photo({ width: 600, height: 800 })];
  const [first, second] = await Promise.all([wide, tall].map(async (bytes) => (await upload(bytes)).headers.get('location')));
  const fields = { 'mp-channel': 'photos', name: 'Birds', 'photo[]': [first, second], 'mp-photo-alt[]': ['A heron', 'A gull'], ...changes };
  return postForm(Object.entries(fields).flatMap(([name, values]) => [values].flat().map((value) => [name, value])));
};

test('a gallery goes in its room, with its photos in order', async () => {
  const response = await gallery({ published: '2022-12-22T17:00:00.000Z' });
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('location'), `${env.ME}photos/birds/`);
  const { path, file, data } = only();
  assert.equal(path, 'content/photos/birds.md');
  assert.equal(data.title, 'Birds');
  assert.deepEqual(data.tags, ['photo']);
  assert.ok(file.includes('\ndate: 2022-12-22T12:00:00-05:00\n'));
  assert.deepEqual(data.photos.map(({ alt, width }) => [alt, width]), [['A heron', 2400], ['A gull', 600]]);
  assert.ok(!file.includes('u-bridgy'));

  // Eleventy drops a leading date from an address unless it is spelled out.
  const print = await gallery({ 'mp-channel': 'prints', name: '2022-12-22 "Sheepshead"', content: 'On mulberry paper.' });
  assert.equal(print.headers.get('location'), `${env.ME}prints/2022-12-22-sheepshead/`);
  const { data: printed } = matter(files.get('content/prints/2022-12-22-sheepshead.md'));
  assert.deepEqual(printed.tags, ['print']);
  assert.equal(printed.permalink, '/prints/2022-12-22-sheepshead/');
});

test('an incomplete gallery is refused, and so is an unknown room', async () => {
  for (const [changes, reason] of [
    [{ name: '' }, /needs a title/],
    [{ 'photo[]': [], content: 'No photos' }, /at least one photo/],
    [{ 'mp-photo-alt[]': ['A heron', ' '] }, /alt text/],
    [{ 'mp-channel': 'videos' }, /no channel/],
    [{ 'in-reply-to': 'https://example.com/' }, /reply/],
  ]) {
    const response = await gallery(changes);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error_description, reason);
  }
  assert.equal(files.size, 0);
  assert.equal((await gallery({ 'mp-channel': 'default' })).headers.get('location'), `${env.ME}articles/birds/`);
});

// --- Watched ---

const HEAT = { name: 'Heat', category: 'film', published: '1995', author: 'Michael Mann', url: 'https://en.wikipedia.org/wiki/Heat_(1995_film)', uid: 'Q42198' };
const watch = (cite, properties = {}) => {
  const listed = Object.fromEntries(Object.entries(cite).map(([name, value]) => [name, [value]]));
  return postJson({ type: ['h-entry'], properties: { published: [at[1]], 'watch-of': [{ type: ['h-cite'], properties: listed }], ...properties } });
};

test('a film watched needs no words, and records what was looked up', async () => {
  const response = await watch(HEAT, { content: [''] });
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('location'), `${env.ME}watched/heat-1995/`);
  assert.equal(only().path, 'content/watched/heat-1995.md');
  assert.equal(
    only().file,
    `---
date: 2026-12-28T19:18:07-05:00
permalink: /watched/heat-1995/
watched:
  medium: film
  title: "Heat"
  year: 1995
  by: "Michael Mann"
  url: "https://en.wikipedia.org/wiki/Heat_(1995_film)"
  wikidata: Q42198
tags:
  - "watch"
templateEngineOverride: md
---


`,
  );
  assert.deepEqual(commits, [{ message: 'Watched: heat-1995', branch: 'main' }]);
});

test('a season, an accent, and a title with nothing to make an address from', async () => {
  await watch({ name: 'Shōgun', category: 'series', published: '2024', season: '1' });
  assert.deepEqual(matter(files.get('content/watched/shogun-season-1.md')).data.watched, { medium: 'series', title: 'Shōgun', year: 2024, season: 1 });
  await watch({ name: '乱', category: 'film', published: '1985' });
  assert.ok(files.has('content/watched/watch-2026-12-28-1918.md'));
  await watch({ name: 'It\'s "odd": a\nb', category: 'film' });
  assert.equal(matter(files.get('content/watched/its-odd-a-b.md')).data.watched.title, 'It\'s "odd": a\nb');
});

test('watching it again is another post; sending it twice is not', async () => {
  await watch(HEAT);
  assert.match((await watch(HEAT)).headers.get('location'), /heat-1995\/$/);
  assert.equal(commits.length, 1);
  const again = await watch(HEAT, { published: ['2027-01-02T12:00:00-05:00'] });
  assert.match(again.headers.get('location'), /heat-1995-2027-01-02\/$/);
});

test('something watched that makes no sense is refused', async () => {
  for (const [cite, properties, reason] of [
    [{ ...HEAT, name: '' }, {}, /name/],
    [{ ...HEAT, category: 'opera' }, {}, /film/],
    [{ ...HEAT, published: 'mid-nineties' }, {}, /four digits/],
    [{ ...HEAT, season: '2' }, {}, /season/],
    [{ ...HEAT, category: 'series', season: 'two' }, {}, /season/],
    [{ ...HEAT, url: 'javascript:alert(1)' }, {}, /web address/],
    [{ ...HEAT, uid: 'Q1\npermalink: /' }, {}, /Wikidata/],
    [HEAT, { 'in-reply-to': ['https://example.com/'] }, /reply/],
  ]) {
    const response = await watch(cite, properties);
    assert.equal(response.status, 400, String(reason));
    assert.match((await response.json()).error_description, reason);
  }
  assert.equal((await postForm([['watch-of', 'https://example.com/film']])).status, 400);
  assert.equal(files.size, 0);
});

test('it is a post once something is said about it, and only then', async () => {
  const listed = (path) => {
    const { data, content } = matter(files.get(path));
    return isCatalogueOnly({ data: { ...data, page: { rawInput: content } } });
  };
  await watch(HEAT, { 'mp-syndicate-to': both.map(([, target]) => target) });
  assert.equal(listed('content/watched/heat-1995.md'), true);
  await watch({ ...HEAT, name: 'Ronin' }, { content: ['The car chase.'], 'mp-syndicate-to': both.map(([, target]) => target) });
  assert.equal(listed('content/watched/ronin-1995.md'), false);
  assert.match(files.get('content/watched/ronin-1995.md'), /u-bridgy-fed[^]*u-bridgy"/);
  await postForm([['content', ''], ['photo', (await upload(await photo())).headers.get('location')], ['mp-photo-alt', 'x'], ['mp-slug', 'n']]);
  assert.equal(listed('content/notes/n.md'), false);
});

test('a cover is the season’s if it has one, else the series’, and never stops a build', async () => {
  const tmdb = {
    '/find/Q1?external_source=wikidata_id': { movie_results: [], tv_results: [{ id: 7, poster_path: '/series.jpg' }] },
    '/tv/7/season/4': { poster_path: '/four.jpg' },
    '/tv/7/season/5': { poster_path: null },
    '/find/Q2?external_source=wikidata_id': { movie_results: [{ id: 8, poster_path: null }], tv_results: [] },
  };
  const ask = async (path) => tmdb[path] ?? Promise.reject(new Error('404'));
  const series = { medium: 'series', wikidata: 'Q1' };
  assert.equal(await findPoster({ ...series, season: 4 }, ask), '/four.jpg');
  assert.equal(await findPoster({ ...series, season: 5 }, ask), '/series.jpg');
  assert.equal(await findPoster({ ...series, season: 6 }, ask), '/series.jpg');
  assert.equal(await findPoster(series, ask), '/series.jpg');
  assert.equal(await findPoster({ medium: 'film', wikidata: 'Q1' }, ask), null);
  assert.equal(await findPoster({ medium: 'film', wikidata: 'Q2' }, ask), null);
  assert.equal(await findPoster({ medium: 'film', wikidata: 'Q3' }, ask), null);
  assert.equal(await findPoster({ medium: 'film' }, () => assert.fail('nothing to ask')), null);
  assert.match(posterHtml('/a.jpg', '7rem'), /src="https:\/\/image\.tmdb\.org\/t\/p\/w342\/a\.jpg"/);
});

test('a link preview has the title on it if it can, and never stops a build', async () => {
  const tmdb = {
    '/find/Q1?external_source=wikidata_id': { movie_results: [{ id: 1, backdrop_path: '/plain.jpg' }], tv_results: [] },
    '/movie/1/images?include_image_language=en': { backdrops: [{ file_path: '/titled.jpg' }, { file_path: '/other.jpg' }] },
    '/find/Q2?external_source=wikidata_id': { movie_results: [], tv_results: [{ id: 2, backdrop_path: '/plain.jpg' }] },
    '/tv/2/images?include_image_language=en': { backdrops: [] },
    '/find/Q3?external_source=wikidata_id': { movie_results: [{ id: 3, backdrop_path: '/plain.jpg' }] },
    '/find/Q4?external_source=wikidata_id': { movie_results: [{ id: 4, backdrop_path: null }] },
  };
  const ask = async (path) => tmdb[path] ?? Promise.reject(new Error('404'));
  const url = (name) => `https://image.tmdb.org/t/p/w1280/${name}.jpg`;
  assert.equal(await findPreview({ medium: 'film', wikidata: 'Q1' }, ask), url('titled'));
  assert.equal(await findPreview({ medium: 'series', season: 4, wikidata: 'Q2' }, ask), url('plain'));
  assert.equal(await findPreview({ medium: 'film', wikidata: 'Q3' }, ask), url('plain')); // no answer about its pictures
  assert.equal(await findPreview({ medium: 'film', wikidata: 'Q4' }, ask), null);
  assert.equal(await findPreview({ medium: 'film', wikidata: 'Q5' }, ask), null);
  assert.equal(await findPreview({ medium: 'film' }, () => assert.fail('nothing to ask')), null);
});

test('names and facts read well with whatever is known', () => {
  assert.equal(watchedName({ title: 'Heat', year: 1995 }), 'Heat (1995)');
  assert.equal(watchedName({ title: 'Slow Horses', year: 2022, season: 4 }), 'Slow Horses, season 4');
  assert.equal(watchedName({ title: 'Heat' }), 'Heat');
  assert.equal(watchedFacts({ medium: 'film', year: 1995, by: 'Michael Mann' }), 'Film · 1995 · Michael Mann');
  assert.equal(watchedFacts({ medium: 'series', year: 2022, season: 4 }), 'Series');
  const cite = watchedCite({ title: '<b>&"', url: 'https://example.com/?a="&b' });
  assert.equal(cite, '<cite class="u-watch-of h-cite"><a class="u-url p-name" href="https://example.com/?a=&quot;&amp;b">&lt;b&gt;&amp;&quot;</a></cite>');
});

test('photos go between the text and the Bridgy links', () => {
  const photos = [{ id: 'a', width: 4, height: 3, alt: 'A' }];
  const order = (content) => addPhotos(content, photos).match(/Text|class="photos"|u-bridgy-fed|u-bridgy"/g);
  const links = '<a class="u-bridgy-fed" href="https://fed.brid.gy/" hidden="from-humans"></a>\n<a class="u-bridgy" href="https://brid.gy/publish/bluesky"></a>\n';
  assert.deepEqual(order(`Text\n\n${links}`), ['Text', 'class="photos"', 'u-bridgy-fed', 'u-bridgy"']);
  assert.deepEqual(order(links), ['class="photos"', 'u-bridgy-fed', 'u-bridgy"']);
  assert.deepEqual(order('Text'), ['Text', 'class="photos"']);
});

test('a photo without alt text is refused, and stops the build', async () => {
  const url = (await upload(await photo({ width: 300, height: 200 }))).headers.get('location');
  assert.equal((await postForm([['content', 'x'], ['photo', url]])).status, 400);
  assert.equal((await postForm([['content', 'x'], ['photo[]', url], ['photo[]', url], ['mp-photo-alt[]', 'One']])).status, 400);
  const response = await postJson({ type: ['h-entry'], properties: { photo: [{ value: url, alt: ' ' }] } });
  assert.match((await response.json()).error_description, /alt text/);
  assert.equal(files.size, 0);
  assert.throws(() => photosHtml([{ id: 'a', width: 1, height: 1, alt: '' }]), /alt text/);
});

test('GitHub trouble is reported, and a race is retried', async () => {
  failures = [409];
  assert.equal((await postForm([['content', 'x']])).status, 202);
  failures = [401];
  const response = await postForm([['content', 'y'], ['mp-slug', 'y']]);
  assert.equal(response.status, 502);
  assert.doesNotMatch(await response.text(), /github-secret/);
});

test('queries need a token', async () => {
  const get = async (q, auth) => worker.fetch(new Request(`${env.ENDPOINT}?q=${q}`, { headers: auth ? { Authorization: `Bearer ${auth}` } : {} }), env);
  assert.equal((await get('config')).status, 401);
  const config = await (await get('config', await token())).json();
  assert.equal(config['syndicate-to'].length, 2);
  assert.equal(config['media-endpoint'], 'https://micropub.michaelbishop.me/media');
  assert.deepEqual(Object.keys(await (await get('syndicate-to', await token())).json()), ['syndicate-to']);
  assert.deepEqual((await (await get('channel', await token())).json()).channels.map(({ uid }) => uid), ['default', 'photos', 'prints']);
  assert.equal((await get('constructor', await token())).status, 400);
});

test('it refuses to run half-configured', async () => {
  const response = await postForm([['content', 'x']], { settings: { ...env, ISSUER: '' } });
  assert.equal(response.status, 500);
  assert.equal(files.size, 0);
});

test('times are local, across daylight saving', () => {
  assert.equal(localTime(new Date('2026-07-01T03:05:09Z'), 'America/New_York').iso, '2026-06-30T23:05:09-04:00');
  assert.equal(localTime(new Date('2026-12-29T05:05:09Z'), 'America/New_York').iso, '2026-12-29T00:05:09-05:00');
  assert.equal(localTime(new Date('2026-12-29T05:05:09Z'), 'UTC').iso, '2026-12-29T05:05:09+00:00');
});

test('the home page and the Worker name the same endpoint and issuer', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const head = read('../_includes/head.njk');
  const setting = (name) => read('wrangler.jsonc').match(new RegExp(`"${name}": "([^"]*)"`))[1];
  const link = (rel) => head.match(new RegExp(`rel="${rel}" href="([^"]*)"`))[1];
  assert.equal(link('micropub'), setting('ENDPOINT'));
  // https://host/s/ID/ <-> https://host/.well-known/oauth-authorization-server/s/ID
  const issuer = new URL(setting('ISSUER'));
  assert.equal(
    link('indieauth-metadata'),
    `${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/$/, '')}`,
  );
});
