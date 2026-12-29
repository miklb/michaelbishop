/**
 * Sign-in with IndieKey: https://indiekey.id/docs/developers
 *
 * Access tokens last an hour. Each refresh token works once, and using one
 * twice revokes the whole sign-in, so only one refresh may run at a time.
 */

export const ISSUER = 'https://indiekey.id/s/fk061yx5rpmmt6se/';
const AUTHORIZE_URL = `${ISSUER}auth`;
const TOKEN_URL = 'https://indiekey.id/token';
const REVOKE_URL = 'https://indiekey.id/revoke';
const ME = 'https://michaelbishop.me/';

const clientId = () => `${location.origin}/client.json`;
const redirectUri = () => `${location.origin}/`;

export class SignedOut extends Error {}

const read = (key) => JSON.parse(localStorage.getItem(key) ?? 'null');
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));

export const isSignedIn = () => read('tokens') !== null;

export async function startSignIn() {
  const verifier = randomString();
  const state = randomString();
  write('sign-in', { verifier, state });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId(),
    redirect_uri: redirectUri(),
    state,
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
    scope: 'create',
    me: ME,
  });
  location.assign(`${AUTHORIZE_URL}?${query}`);
}

/** Finishes a sign-in if IndieKey has just sent us back. Throws if it failed. */
export async function finishSignIn() {
  const query = new URLSearchParams(location.search);
  if (!query.has('state')) return;
  history.replaceState(null, '', '/'); // don't leave the code in the address bar

  const started = read('sign-in');
  localStorage.removeItem('sign-in');
  if (!started || query.get('state') !== started.state || query.get('iss') !== ISSUER) {
    throw new Error('That sign-in could not be matched to this device. Try again.');
  }
  if (query.has('error')) {
    throw new Error(query.get('error') === 'access_denied' ? 'Sign-in was cancelled.' : 'IndieKey could not sign you in.');
  }

  const response = await requestTokens({
    grant_type: 'authorization_code',
    code: query.get('code'),
    redirect_uri: redirectUri(),
    code_verifier: started.verifier,
  });
  const granted = await response.json().catch(() => ({}));
  if (!response.ok || !granted.access_token) throw new Error('IndieKey did not give permission to post. Try again.');
  if (granted.me !== ME) throw new Error(`Sign in as ${ME}, not ${granted.me}.`);
  saveTokens(granted);
}

/** A usable access token. Pass the one that was just refused to replace it. */
export async function accessToken(refused) {
  return navigator.locks.request('tokens', async () => {
    const tokens = read('tokens');
    if (!tokens) throw new SignedOut();
    if (tokens.access !== refused && tokens.expires > Date.now() + 60_000) return tokens.access;

    const response = tokens.refresh
      ? await requestTokens({ grant_type: 'refresh_token', refresh_token: tokens.refresh })
      : null;
    // IndieKey being down is not the same as being signed out.
    if (response?.status >= 500) throw new Error('IndieKey is not responding. Try again in a minute.');
    const granted = response?.ok ? await response.json() : null;
    if (!granted?.access_token) {
      localStorage.removeItem('tokens');
      throw new SignedOut();
    }
    return saveTokens(granted, tokens.refresh);
  });
}

export async function signOut() {
  const tokens = read('tokens');
  localStorage.removeItem('tokens');
  if (!tokens) return;
  // Signed out here whatever happens; this also cancels it at IndieKey.
  await fetch(REVOKE_URL, { method: 'POST', body: new URLSearchParams({ token: tokens.access }) }).catch(() => {});
}

function requestTokens(fields) {
  return fetch(TOKEN_URL, { method: 'POST', body: new URLSearchParams({ client_id: clientId(), ...fields }) });
}

function saveTokens({ access_token: access, refresh_token: refresh, expires_in: seconds = 3600 }, previous) {
  write('tokens', { access, refresh: refresh ?? previous, expires: Date.now() + seconds * 1000 });
  return access;
}

const randomString = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
