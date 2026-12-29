import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';

const HOME = 'https://micropub.michaelbishop.me/';
const ME = 'https://michaelbishop.me/';

// The few browser features auth.js uses. Node already has crypto and locks.
const saved = new Map();
let visited, requests, answer;
globalThis.localStorage = {
  getItem: (key) => saved.get(key) ?? null,
  setItem: (key, value) => saved.set(key, value),
  removeItem: (key) => saved.delete(key),
};
globalThis.history = { replaceState: () => (location.search = '') };
globalThis.fetch = async (url, { body }) => {
  requests.push({ url, ...Object.fromEntries(body) });
  await new Promise((resolve) => setTimeout(resolve, 5));
  return answer(requests.length);
};
beforeEach(() => {
  saved.clear();
  visited = null;
  requests = [];
  globalThis.location = { origin: HOME.slice(0, -1), search: '', assign: (url) => (visited = new URL(url)) };
});

const { accessToken, finishSignIn, isSignedIn, ISSUER, SignedOut, signOut, startSignIn } = await import('./client/auth.js');

const grant = (n) => Response.json({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600, me: ME });
const signedIn = (expires) => saved.set('tokens', JSON.stringify({ access: 'access-0', refresh: 'refresh-0', expires }));
const tokens = () => JSON.parse(saved.get('tokens'));

async function comeBack(changes = {}) {
  await startSignIn();
  const query = { code: 'abc', state: visited.searchParams.get('state'), iss: ISSUER, ...changes };
  location.search = `?${new URLSearchParams(query)}`;
  return finishSignIn();
}

test('signing in uses PKCE and keeps the tokens', async () => {
  answer = grant;
  await comeBack();
  assert.equal(visited.origin + visited.pathname, `${ISSUER}auth`);
  assert.equal(visited.searchParams.get('scope'), 'create');
  const [{ code_verifier: verifier, ...sent }] = requests;
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(verifier))).toString('base64url');
  assert.equal(visited.searchParams.get('code_challenge'), digest);
  assert.equal(sent.client_id, `${HOME}client.json`);
  assert.equal(sent.redirect_uri, HOME);
  assert.equal(await accessToken(), 'access-1');
  assert.equal(location.search, '');
});

test('a sign-in we did not start, or for someone else, is refused', async () => {
  answer = grant;
  await assert.rejects(comeBack({ state: 'forged' }));
  await assert.rejects(comeBack({ iss: 'https://indiekey.id/s/other/' }));
  location.search = '?code=abc&state=x&iss=y';
  await assert.rejects(finishSignIn());
  assert.equal(requests.length, 0);

  answer = () => Response.json({ access_token: 'a', me: 'https://example.com/' });
  await assert.rejects(comeBack());
  await assert.rejects(comeBack({ error: 'access_denied' }), /cancelled/);
  assert.equal(isSignedIn(), false);
});

test('a refresh token is only ever used once', async () => {
  signedIn(Date.now() - 1);
  answer = grant;
  const results = await Promise.all([accessToken(), accessToken(), accessToken()]);
  assert.deepEqual(results, ['access-1', 'access-1', 'access-1']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].refresh_token, 'refresh-0');
  assert.equal(tokens().refresh, 'refresh-1');
});

test('a refused token is replaced once, however many callers had it', async () => {
  signedIn(Date.now() + 3_600_000);
  answer = grant;
  assert.equal(await accessToken(), 'access-0');
  assert.deepEqual(await Promise.all([accessToken('access-0'), accessToken('access-0')]), ['access-1', 'access-1']);
  assert.equal(requests.length, 1);
});

test('an outage does not sign you out, but a revoked sign-in does', async () => {
  signedIn(Date.now() - 1);
  answer = () => new Response('', { status: 503 });
  await assert.rejects(accessToken(), /not responding/);
  answer = () => {
    throw new TypeError('offline');
  };
  await assert.rejects(accessToken(), TypeError);
  assert.equal(isSignedIn(), true);

  answer = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  await assert.rejects(accessToken(), SignedOut);
  assert.equal(isSignedIn(), false);
});

test('signing out cancels the token at IndieKey, and works offline', async () => {
  signedIn(Date.now() + 3_600_000);
  answer = () => {
    throw new TypeError('offline');
  };
  await signOut();
  assert.equal(isSignedIn(), false);
  assert.deepEqual(requests, [{ url: 'https://indiekey.id/revoke', token: 'access-0' }]);
});

test('the client agrees with the Worker and with its own metadata', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const config = read('wrangler.jsonc');
  assert.ok(config.includes(`"ISSUER": "${ISSUER}"`));
  assert.ok(config.includes(`"ENDPOINT": "${HOME}micropub"`));

  const metadata = JSON.parse(read('client/client.json'));
  assert.equal(metadata.client_id, `${HOME}client.json`);
  assert.deepEqual(metadata.redirect_uris, [HOME]);

  const longEdge = (path) => read(path).match(/const LONG_EDGE = (\d+);/)[1];
  assert.equal(longEdge('client/photos.js'), longEdge('media.js'));

  const targets = [...read('worker.js').matchAll(/^const (?:FEDIVERSE|BLUESKY) = '(.+)';$/gm)].map((match) => match[1]);
  assert.equal(targets.length, 2);
  for (const target of targets) assert.ok(read('client/index.html').includes(`value="${target}"`), target);

  const rooms = read('worker.js').match(/^const ROOMS = \{ (.+) \};$/m)[1].match(/\w+(?=:)/g);
  assert.deepEqual([...read('client/index.html').matchAll(/name="room" value="(\w+)"/g)].map((match) => match[1]), rooms);
});
