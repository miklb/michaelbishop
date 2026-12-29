import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import matter from 'gray-matter';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import worker, { localTime } from './worker.js';

const env = {
  ME: 'https://michaelbishop.me/',
  ENDPOINT: 'https://micropub.michaelbishop.me/micropub',
  ISSUER: 'https://indiekey.id/s/test/',
  JWKS_URL: 'https://indiekey.id/jwks',
  GITHUB_REPO: 'miklb/michaelbishop',
  GITHUB_TOKEN: 'github-secret',
  TIME_ZONE: 'America/New_York',
};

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
let files, commits, failures, livePages;
beforeEach(() => {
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
    [['content', 'x'], ['photo', 'https://example.com/a.jpg']],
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

test('file uploads are refused; multipart text is fine', async () => {
  const headers = { Authorization: `Bearer ${await token()}` };
  const form = new FormData();
  form.set('content', 'multipart');
  assert.equal((await send({ method: 'POST', headers, body: form })).status, 202);
  form.set('photo', new Blob(['jpeg']), 'a.jpg');
  assert.equal((await send({ method: 'POST', headers, body: form })).status, 400);
  const tooBig = await send({ method: 'POST', headers: { ...headers, 'Content-Length': '300000' }, body: form });
  assert.equal(tooBig.status, 413);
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
  assert.equal(config['media-endpoint'], undefined);
  assert.deepEqual(Object.keys(await (await get('syndicate-to', await token())).json()), ['syndicate-to']);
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
