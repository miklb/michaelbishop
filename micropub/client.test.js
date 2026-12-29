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
const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = realFetch;
  saved.clear();
  visited = null;
  requests = [];
  globalThis.location = { origin: HOME.slice(0, -1), search: '', assign: (url) => (visited = new URL(url)) };
});

const { accessToken, finishSignIn, isSignedIn, ISSUER, SignedOut, signOut, startSignIn } = await import('./client/auth.js');

const { details, search } = await import('./client/lookup.js');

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

// Wikidata's answers, cut down to what lookup.js reads.
function wikidata(answers) {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(new URL(url).searchParams);
    return answers.shift();
  };
  return asked;
}
const claim = (value, rank = 'normal') => ({ rank, mainsnak: { datavalue: { value } } });

test('a lookup puts the exact title first, then the best known', async () => {
  const found = (title, links) => ({ title, pageprops: { 'wb-sitelinks': String(links) } });
  const named = (label, about, ...aliases) => ({
    labels: label ? { en: { value: label } } : {},
    descriptions: about ? { en: { value: about } } : {},
    aliases: { en: aliases.map((value) => ({ value })) },
  });
  const asked = wikidata([
    Response.json({ query: { pages: [found('Q1', 50), found('Q2', 9), found('Q3', 60), { title: 'Q4' }, found('Q5', 99)] } }),
    Response.json({ entities: {
      Q1: named('The Heat', '2013 film', 'Heat'), Q2: named('Heat', '1972 film'), Q3: named('HEAT', '1995 film'), Q4: named(''), Q5: named('Heat Wave'),
    } }),
  ]);
  assert.deepEqual(await search('heat'), [
    { id: 'Q3', title: 'HEAT', about: '1995 film' },
    { id: 'Q2', title: 'Heat', about: '1972 film' },
    { id: 'Q1', title: 'The Heat', about: '2013 film' },
    { id: 'Q5', title: 'Heat Wave', about: '' },
  ]);
  assert.equal(asked[0].get('gsrsearch'), 'heat haswbstatement:P4947|P4983');
  assert.equal(asked[1].get('ids'), 'Q1|Q2|Q3|Q4|Q5');
});

test('nothing found is an empty list, and search characters are left out', async () => {
  const asked = wikidata([Response.json({ batchcomplete: true })]);
  assert.deepEqual(await search('Mission: "Impossible"|x'), []);
  assert.equal(asked[0].get('gsrsearch'), 'Mission   Impossible  x haswbstatement:P4947|P4983');
});

test('details: the first release, the directors, and a link', async () => {
  wikidata([
    Response.json({ entities: { Q3: {
      claims: {
        P4947: [claim('949')],
        P577: [claim({ time: '+1996-02-00T00:00:00Z' }), claim({ time: '+1995-12-15T00:00:00Z' }), claim({ time: '+1901-01-01T00:00:00Z' }, 'deprecated')],
        P57: [claim({ id: 'Q7' }), claim({ id: 'Q8' })],
      },
      sitelinks: { enwiki: { title: 'Heat (1995 film)' } },
    } } }),
    Response.json({ entities: { Q7: { labels: { en: { value: 'A' } } }, Q8: { labels: { en: { value: 'B' } } } } }),
  ]);
  assert.deepEqual(await details({ id: 'Q3', title: 'Heat', about: '' }), {
    medium: 'film', title: 'Heat', year: '1995', by: 'A and B', url: 'https://en.wikipedia.org/wiki/Heat_(1995_film)', wikidata: 'Q3',
  });

  // An unknown date is a claim with no value.
  wikidata([Response.json({ entities: { Q9: { claims: { P4983: [claim('1')], P580: [{ rank: 'normal', mainsnak: {} }] } } } })]);
  assert.deepEqual(await details({ id: 'Q9', title: 'X', about: 'series (2022–)' }), {
    medium: 'series', title: 'X', year: '2022', by: '', url: 'https://www.themoviedb.org/tv/1', wikidata: 'Q9',
  });

  wikidata([Response.json({ entities: { Q10: { claims: { P4947: [claim('2')] }, sitelinks: {} } } })]);
  assert.equal((await details({ id: 'Q10', title: 'Y', about: '' })).url, 'https://www.themoviedb.org/movie/2');
});

test('when Wikidata is busy or down, it says what to do', async () => {
  wikidata([new Response('', { status: 429 }), new Response('', { status: 503 })]);
  await assert.rejects(search('x'), /minute/);
  await assert.rejects(search('x'), /yourself/);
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
