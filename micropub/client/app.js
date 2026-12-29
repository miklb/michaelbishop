import { accessToken, finishSignIn, isSignedIn, SignedOut, signOut, startSignIn } from './auth.js';
import { forgetPicture, keepPicture, recallPicture, shrink } from './photos.js';

const ENDPOINT = '/micropub';
const MEDIA_ENDPOINT = '/media';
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

// Changed since the last try, so it is a new post with a new time.
const edited = () => saveDraft({ published: undefined });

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
  });
  edited();
});

// Return in a one-line field would otherwise publish the post.
form.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || !event.target.matches('.line')) return;
  event.preventDefault();
  content.focus();
});

// --- Photos ----------------------------------------------------------------

const photoList = document.querySelector('#photos');
const photoInput = document.querySelector('#add-photos input');
const photoTemplate = document.querySelector('#photo');

// The draft lists them in order, as { id, alt, url }. The pictures stay on the
// phone until the post is sent; url is set once the server has one, so trying
// again doesn't send it twice.
const photos = () => draft.photos ?? [];
const pictures = new Map(); // id → Blob

function showPhotos() {
  for (const img of photoList.querySelectorAll('img')) URL.revokeObjectURL(img.src);
  photoList.replaceChildren(
    ...photos().map((photo) => {
      const item = photoTemplate.content.cloneNode(true).firstElementChild;
      item.querySelector('img').src = URL.createObjectURL(pictures.get(photo.id));
      const alt = item.querySelector('.alt');
      alt.value = photo.alt;
      alt.addEventListener('input', () => (photo.alt = alt.value)); // the form's listener saves it
      item.querySelector('.remove').addEventListener('click', () => {
        forgetPicture(photo.id);
        setPhotos(photos().filter((other) => other !== photo));
      });
      return item;
    }),
  );
  content.required = photos().length === 0;
}

function setPhotos(changed) {
  saveDraft({ photos: changed });
  edited();
  showPhotos();
}

async function addPhoto(file) {
  const id = crypto.randomUUID();
  const picture = await shrink(file);
  pictures.set(id, picture);
  await keepPicture(id, picture);
  setPhotos([...photos(), { id, alt: '' }]);
}

async function restorePhotos() {
  const found = await Promise.all(photos().map(({ id }) => recallPicture(id)));
  const kept = photos().filter(({ id }, i) => found[i] && pictures.set(id, found[i]));
  if (kept.length < photos().length) {
    show('A photo in your draft was lost. Please add it again.');
    message.classList.add('error');
    saveDraft({ photos: kept });
  }
  showPhotos();
}

photoInput.addEventListener('change', async () => {
  const files = [...photoInput.files];
  photoInput.value = ''; // so that the same photo can be picked again
  busy();
  show('');
  // One at a time: several full-size photos at once can exhaust a phone.
  for (const file of files) {
    try {
      await addPhoto(file);
    } catch (error) {
      showError(error);
    }
  }
  showSession();
  photoList.querySelector('.alt:placeholder-shown')?.focus();
});

async function sendPhotos() {
  let sent = 0;
  const progress = () => photos().length > 0 && show(`Sending photos… ${sent} of ${photos().length}`);
  progress();
  // Lets the rest finish if one fails, so only that one is sent next time.
  const results = await Promise.allSettled(
    photos().map(async (photo) => {
      if (!photo.url) {
        const body = new FormData();
        body.set('file', pictures.get(photo.id), 'photo.jpg');
        photo.url = await locationOf(await micropub(MEDIA_ENDPOINT, { method: 'POST', body }));
        saveDraft({});
      }
      sent++;
      progress();
    }),
  );
  const failure = results.find(({ status }) => status === 'rejected');
  if (failure) throw failure.reason;
}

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
    await sendPhotos();
    const url = await locationOf(await micropub(ENDPOINT, { method: 'POST', body: postBody() }));
    show('');
    localStorage.setItem('publishing', JSON.stringify({ url, since: Date.now() }));
    // Start afresh, with both switches back on.
    for (const { id } of photos()) forgetPicture(id);
    draft = {};
    localStorage.removeItem('draft');
    showDraft();
    showPhotos();
    watch();
  } catch (error) {
    showError(error);
  } finally {
    showSession();
  }
});

// The address of what was just sent, or an error saying why there isn't one.
async function locationOf(response) {
  if (response.ok) return response.headers.get('location');
  const { error_description: reason } = await response.json().catch(() => ({}));
  if (response.status < 500) edited();
  throw new Error(reason ?? `The server answered ${response.status}.`);
}

function postBody() {
  const body = new URLSearchParams({ h: 'entry', content: content.value, published: draft.published });
  if (kind.value === 'reply') body.set('in-reply-to', replyTo.value.trim());
  if (kind.value === 'article') {
    body.set('name', title.value);
    if (summary.value.trim()) body.set('summary', summary.value);
  }
  for (const { url, alt } of photos()) {
    body.append('photo[]', url);
    body.append('mp-photo-alt[]', alt);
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
  if (text) button.textContent = text;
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
restorePhotos();
watch();
try {
  if (location.search.includes('state=')) busy('Signing in…');
  await finishSignIn();
} catch (error) {
  showError(error);
}
showSession();
