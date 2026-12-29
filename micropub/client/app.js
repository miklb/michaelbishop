import { accessToken, finishSignIn, isSignedIn, SignedOut, signOut, startSignIn } from './auth.js';
import { details, search } from './lookup.js';
import { forgetPicture, keepPicture, recallPicture, shrink, thumbnail } from './photos.js';

const ENDPOINT = '/micropub';
const MEDIA_ENDPOINT = '/media';
const POLL_EVERY = 5_000;
const GIVE_UP_AFTER = 5 * 60_000;
// Bridgy Fed ignores posts older than this.
const NEWS_FOR = 14 * 24 * 60 * 60_000;

const form = document.querySelector('form');
const button = document.querySelector('#post');
const signOutButton = document.querySelector('#sign-out');
const message = document.querySelector('#message');
const targets = document.querySelector('.targets');
const seasonLabel = document.querySelector('#season');
const lookUpButton = document.querySelector('#look-up');
const results = document.querySelector('#results');
const by = document.querySelector('#by');
const { kind, room, content, title, medium, year, season, summary, date, replyTo, fediverse, bluesky } = form.elements;

// --- Draft -----------------------------------------------------------------

const fields = { content, title, year, season, summary, date, replyTo };
let draft = JSON.parse(localStorage.getItem('draft') ?? '{}');

function showDraft() {
  kind.value = draft.kind ?? 'note';
  room.value = draft.room ?? 'photos';
  medium.value = draft.medium ?? 'film';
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
  // data-for lists the kinds something is for. Replies are never sent to the
  // fediverse (see article.njk).
  for (const part of form.querySelectorAll('[data-for]')) {
    part.hidden = !part.dataset.for.split(' ').includes(kind.value);
    // Disabled fields are neither checked nor sent.
    for (const field of part.querySelectorAll('input')) field.disabled = part.hidden;
  }
  const watched = kind.value === 'watched';
  seasonLabel.hidden = medium.value !== 'series';
  season.disabled = !watched || seasonLabel.hidden;
  title.enterKeyHint = watched ? 'search' : 'next';
  by.textContent = draft.found?.by ?? '';
  const gallery = kind.value === 'gallery';
  content.placeholder = gallery || watched ? 'Anything to say about it?' : 'What’s on your mind?';
  content.required = !gallery && !watched && photos().length === 0;
  photoInput.required = gallery && photos().length === 0;
  // Safari shows today's date in an empty date field, as if it were filled in.
  date.classList.toggle('empty', !date.value);
  // And when a script empties one, as we do after each post, it goes on calling
  // the field invalid and won't send the form. This makes it look again.
  date.setCustomValidity('');
  // Old work posted now isn't news. Nor is something watched, until there is
  // something to say about it: it then goes in the log as well (_config/watched.js).
  const said = content.value.trim() !== '' || photos().length > 0;
  const recent = !date.value || Date.now() - new Date(date.value) < NEWS_FOR;
  targets.hidden = (gallery && date.value !== '') || (watched && !(said && recent));
}

form.addEventListener('input', ({ target }) => {
  // Changed by hand, so it may no longer be what was looked up.
  if ([title, year].includes(target) || target.name === 'medium') draft.found = undefined;
  showKind();
  saveDraft({
    kind: kind.value,
    room: room.value,
    medium: medium.value,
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
  if (event.target === title && kind.value === 'watched') lookUp();
  else content.focus();
});

// --- Looking up a film or series -------------------------------------------

lookUpButton.addEventListener('click', lookUp);

async function lookUp() {
  if (!title.value.trim()) return title.focus();
  await whileBusy('Looking it up…', async () => {
    const found = await search(title.value);
    results.replaceChildren(...(found.length > 1 ? found.map(resultItem) : []));
    if (found.length === 0) show('Wikidata has nothing by that name. You can fill it in yourself.');
    if (found.length === 1) await fillIn(found[0]);
  });
  results.querySelector('button')?.focus();
}

async function fillIn(result) {
  const { medium: type, title: name, year: released, ...found } = await details(result);
  results.replaceChildren();
  saveDraft({ medium: type, title: name, year: released, season: '', found });
  edited();
  showDraft();
}

function resultItem(result) {
  const item = document.createElement('li');
  const pick = document.createElement('button');
  const about = document.createElement('small');
  pick.type = 'button';
  about.textContent = result.about;
  pick.append(result.title, about);
  pick.addEventListener('click', () => whileBusy('Getting the details…', () => fillIn(result)));
  item.append(pick);
  return item;
}

async function whileBusy(text, work) {
  busy();
  show(text);
  try {
    await work();
    if (message.textContent === text) show('');
  } catch (error) {
    showError(error);
  }
  showSession();
}

// --- Photos ----------------------------------------------------------------

const photoList = document.querySelector('#photos');
const photoInput = document.querySelector('#add-photos input');
const photoTemplate = document.querySelector('#photo');

// The draft lists them in order, as { id, alt, url }. The pictures stay on the
// phone until the post is sent; url is set once the server has one, so trying
// again doesn't send it twice.
const photos = () => draft.photos ?? [];
const pictures = new Map(); // id → { full, small }, both Blobs

function showPhotos() {
  for (const img of photoList.querySelectorAll('img')) URL.revokeObjectURL(img.src);
  photoList.replaceChildren(
    ...photos().map((photo, i) => {
      const item = photoTemplate.content.cloneNode(true).firstElementChild;
      item.querySelector('img').src = URL.createObjectURL(pictures.get(photo.id).small);
      const alt = item.querySelector('.alt');
      alt.value = photo.alt;
      alt.addEventListener('input', () => (photo.alt = alt.value)); // the form's listener saves it
      const cover = item.querySelector('.cover');
      cover.disabled = i === 0;
      if (i === 0) cover.textContent = 'Cover';
      cover.addEventListener('click', () => setPhotos([photo, ...photos().filter((other) => other !== photo)]));
      item.querySelector('.remove').addEventListener('click', () => {
        forgetPicture(photo.id);
        setPhotos(photos().filter((other) => other !== photo));
      });
      return item;
    }),
  );
  showKind();
}

function setPhotos(changed) {
  saveDraft({ photos: changed });
  edited();
  showPhotos();
}

async function addPhoto(file) {
  const id = crypto.randomUUID();
  const full = await shrink(file);
  pictures.set(id, { full, small: await thumbnail(full) });
  await keepPicture(id, full);
  setPhotos([...photos(), { id, alt: '' }]);
}

async function restorePhotos() {
  for (const { id } of photos()) {
    const full = await recallPicture(id);
    if (full) pictures.set(id, { full, small: await thumbnail(full) });
  }
  const kept = photos().filter(({ id }) => pictures.has(id));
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
  let failure;
  // One at a time: several full-size photos at once can exhaust a phone.
  for (const [i, file] of files.entries()) {
    show(`Getting photos ready… ${i + 1} of ${files.length}`);
    await addPhoto(file).catch((error) => (failure ??= error));
  }
  show('');
  if (failure) showError(failure);
  showSession();
  photoList.querySelector('.alt:placeholder-shown')?.focus();
});

async function sendPhotos() {
  let sent = 0;
  const progress = () => photos().length > 0 && show(`Sending photos… ${sent} of ${photos().length}`);
  progress();
  const waiting = [...photos()];
  const sendNext = async () => {
    const photo = waiting.shift();
    if (!photo) return;
    if (!photo.url) {
      const body = new FormData();
      body.set('file', pictures.get(photo.id).full, 'photo.jpg');
      photo.url = await locationOf(await micropub(MEDIA_ENDPOINT, { method: 'POST', body }));
      saveDraft({});
    }
    sent++;
    progress();
    return sendNext();
  };
  // Three at a time. If one fails the others carry on, so there is less to send
  // next time.
  const results = await Promise.allSettled([sendNext(), sendNext(), sendNext()]);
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

  busy();
  show('Posting…');
  try {
    await sendPhotos();
    show('Posting…');
    const url = await locationOf(await micropub(ENDPOINT, { method: 'POST', body: postBody() }));
    show('');
    localStorage.setItem('publishing', JSON.stringify({ url, since: Date.now() }));
    // Start afresh, with both switches back on. Films come in batches.
    for (const { id } of photos()) forgetPicture(id);
    draft = {};
    localStorage.removeItem('draft');
    if (kind.value === 'watched') saveDraft({ kind: 'watched' });
    results.replaceChildren();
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
  // Midday, so that it is the same date in every time zone we might be in.
  const published = date.value && !date.disabled ? new Date(`${date.value}T12:00`).toISOString() : draft.published;
  const body = new URLSearchParams({ h: 'entry', content: content.value, published });
  if (kind.value === 'reply') body.set('in-reply-to', replyTo.value.trim());
  if (kind.value === 'article') {
    body.set('name', title.value);
    if (summary.value.trim()) body.set('summary', summary.value);
  }
  if (kind.value === 'gallery') {
    body.set('mp-channel', room.value);
    body.set('name', title.value);
  }
  for (const { url, alt } of photos()) {
    body.append('photo[]', url);
    body.append('mp-photo-alt[]', alt);
  }
  for (const target of [fediverse, bluesky]) {
    if (target.checked && !target.disabled && !targets.hidden) body.append('mp-syndicate-to[]', target.value);
  }
  return kind.value === 'watched' ? withWatched(body) : body;
}

// A form can't hold an h-cite, so this goes as JSON.
function withWatched(body) {
  const properties = {};
  for (const [name, value] of body) {
    if (name !== 'h') (properties[name.replace('[]', '')] ??= []).push(value);
  }
  const { by: author, url, wikidata: uid } = draft.found ?? {};
  const cite = { name: title.value, category: medium.value, published: year.value, season: season.disabled ? '' : season.value, author, url, uid };
  const given = Object.entries(cite).filter(([, value]) => value);
  properties['watch-of'] = [{ type: ['h-cite'], properties: Object.fromEntries(given.map(([name, value]) => [name, [value]])) }];
  return new Blob([JSON.stringify({ type: ['h-entry'], properties })], { type: 'application/json' });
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

function busy() {
  form.inert = true; // no typing into a draft that is about to be cleared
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
if (photos().length > 0) {
  busy();
  await restorePhotos();
}
try {
  const signingIn = location.search.includes('state=');
  if (signingIn) {
    busy();
    show('Signing in…');
  }
  await finishSignIn();
  if (signingIn) show('');
} catch (error) {
  showError(error);
}
showSession();
