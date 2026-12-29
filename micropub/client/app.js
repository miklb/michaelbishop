import { accessToken, finishSignIn, isSignedIn, SignedOut, signOut, startSignIn } from './auth.js';

const ENDPOINT = '/micropub';
const POLL_EVERY = 5_000;
const GIVE_UP_AFTER = 5 * 60_000;

const form = document.querySelector('form');
const button = document.querySelector('#post');
const signOutButton = document.querySelector('#sign-out');
const message = document.querySelector('#message');
const { kind, content, title, summary, replyTo, fediverse, bluesky } = form.elements;

// --- Draft -----------------------------------------------------------------

const fields = { content, title, summary, replyTo };
let draft = JSON.parse(localStorage.getItem('draft') ?? '{}');

function showDraft() {
  kind.value = draft.kind ?? 'note';
  for (const [name, field] of Object.entries(fields)) field.value = draft[name] ?? '';
  fediverse.checked = draft.fediverse ?? true;
  bluesky.checked = draft.bluesky ?? true;
  showKind();
}

function saveDraft(changes) {
  draft = { ...draft, ...changes };
  localStorage.setItem('draft', JSON.stringify(draft));
}

function showKind() {
  form.dataset.kind = kind.value;
  // Disabled fields are neither checked nor sent.
  replyTo.disabled = kind.value !== 'reply';
  title.disabled = kind.value !== 'article';
  summary.disabled = kind.value !== 'article';
  // Replies are never sent to the fediverse (see article.njk).
  fediverse.disabled = kind.value === 'reply';
}

form.addEventListener('input', () => {
  showKind();
  saveDraft({
    kind: kind.value,
    ...Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.value])),
    fediverse: fediverse.checked,
    bluesky: bluesky.checked,
    // Changed since the last try, so it is a new post with a new time.
    published: undefined,
  });
});

// Return in a one-line field would otherwise publish the post.
form.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || !event.target.matches('.line')) return;
  event.preventDefault();
  content.focus();
});

// --- Posting ---------------------------------------------------------------

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!isSignedIn()) return startSignIn();

  // The server recognises a repeat of the same post by its time and text, so
  // trying again after a dropped connection can't publish it twice.
  if (!draft.published) saveDraft({ published: new Date().toISOString() });

  busy('Posting…');
  show('');
  try {
    const response = await micropub(ENDPOINT, { method: 'POST', body: postBody() });
    if (!response.ok) {
      const { error_description: reason } = await response.json().catch(() => ({}));
      if (response.status < 500) saveDraft({ published: undefined });
      throw new Error(reason ?? `The server answered ${response.status}.`);
    }
    localStorage.setItem('publishing', JSON.stringify({ url: response.headers.get('location'), since: Date.now() }));
    // Start afresh, with both switches back on.
    draft = {};
    localStorage.removeItem('draft');
    showDraft();
    watch();
  } catch (error) {
    showError(error);
  } finally {
    showSession();
  }
});

function postBody() {
  const body = new URLSearchParams({ h: 'entry', content: content.value, published: draft.published });
  if (kind.value === 'reply') body.set('in-reply-to', replyTo.value.trim());
  if (kind.value === 'article') {
    body.set('name', title.value);
    if (summary.value.trim()) body.set('summary', summary.value);
  }
  for (const target of [fediverse, bluesky]) {
    if (target.checked && !target.disabled) body.append('mp-syndicate-to[]', target.value);
  }
  return body;
}

async function micropub(url, options = {}) {
  const send = (token) => fetch(url, { ...options, headers: { Authorization: `Bearer ${token}` } });
  const token = await accessToken();
  const response = await send(token);
  return response.status === 401 ? send(await accessToken(token)) : response;
}

// --- Waiting for the page to exist -----------------------------------------

let timer;
let checking = false;

async function watch() {
  const publishing = localStorage.getItem('publishing');
  if (!publishing || checking || !isSignedIn()) return;
  const { url, since } = JSON.parse(publishing);

  clearTimeout(timer);
  checking = true;
  // Leaves an error about the next post alone.
  if (!message.textContent) show('Publishing… this takes about a minute.');
  // Stays undefined if we couldn't ask, which says nothing about the build.
  const live = await micropub(`${ENDPOINT}?${new URLSearchParams({ q: 'live', url })}`)
    .then((response) => response.json())
    .then((answer) => answer.live)
    .catch(() => undefined);
  checking = false;

  // Another post went out while we were asking about this one.
  if (localStorage.getItem('publishing') !== publishing) return watch();

  if (live) {
    localStorage.removeItem('publishing');
    show('It’s live.', { text: 'Read it', url });
  } else if (live === false && Date.now() - since > GIVE_UP_AFTER) {
    localStorage.removeItem('publishing');
    show('Saved, but not up after five minutes. The site’s build may have failed.', { text: 'Check the page', url });
  } else {
    timer = setTimeout(watch, POLL_EVERY);
  }
}

// Phones pause timers in the background.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) watch();
});

// --- Messages and session --------------------------------------------------

function show(text, link) {
  message.replaceChildren(text);
  message.classList.remove('error');
  if (link) {
    const a = document.createElement('a');
    a.href = link.url;
    a.textContent = link.text;
    message.append(' ', a);
  }
}

function showError(error) {
  console.error(error);
  if (error instanceof SignedOut) show('You’ve been signed out. Your draft is safe: sign in and post again.');
  // fetch() throws a TypeError when it can't connect.
  else if (error instanceof TypeError) show('Couldn’t connect. Your draft is safe, and trying again won’t post it twice.');
  else show(error.message);
  message.classList.add('error');
}

function busy(text) {
  form.inert = true; // no typing into a draft that is about to be cleared
  button.textContent = text;
}

function showSession() {
  const signedIn = isSignedIn();
  form.inert = false;
  button.textContent = signedIn ? 'Post' : 'Sign in';
  // Signing in shouldn't wait for the form to be filled in.
  form.noValidate = !signedIn;
  signOutButton.hidden = !signedIn;
}

signOutButton.addEventListener('click', async () => {
  await signOut();
  show('Signed out.');
  showSession();
});

showDraft();
showSession();
watch();
try {
  if (location.search.includes('state=')) busy('Signing in…');
  await finishSignIn();
} catch (error) {
  showError(error);
}
showSession();
