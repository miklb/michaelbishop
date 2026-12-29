/**
 * Micropub endpoint for michaelbishop.me.
 *
 * Takes a note, reply, article, gallery or something watched from a Micropub
 * client, checks its IndieKey access token, and commits a markdown file to main. Workers Builds and the
 * syndicate workflow take it from there, exactly as they do for QuickPost.
 * Photos are uploaded first, to the media endpoint, and stored in R2: media.js.
 * Our own client is the static files in client/, served from the same address.
 *
 * The files must stay in step with scripts/new-note.js, scripts/new-article.js
 * and app/Sources/QuickPost/PostService.swift.
 */

import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import { BadPhoto, findPhoto, MAX_UPLOAD_BYTES, storePhoto } from './media.js';

const MAX_BODY_BYTES = 256 * 1024;

const FEDIVERSE = 'https://fed.brid.gy/';
const BLUESKY = 'https://brid.gy/publish/bluesky';

const CONFIG = {
  'syndicate-to': [
    { uid: FEDIVERSE, name: 'Fediverse', checked: true },
    { uid: BLUESKY, name: 'Bluesky', checked: true },
  ],
  'post-types': [
    { type: 'note', name: 'Note' },
    { type: 'photo', name: 'Photo' },
    { type: 'reply', name: 'Reply' },
    { type: 'article', name: 'Article' },
    { type: 'watch', name: 'Watched' },
  ],
  // The rooms, as places to post to: content/photos/ and content/prints/.
  channels: [
    { uid: 'default', name: 'The log' },
    { uid: 'photos', name: 'Photos' },
    { uid: 'prints', name: 'Prints' },
  ],
};

// Micropub says to ignore properties we don't know, but quietly dropping one
// of these would publish something other than what was asked for.
const UNSUPPORTED = [
  'video', 'audio', 'like-of', 'repost-of', 'bookmark-of', 'rsvp', 'checkin',
];

const REQUIRED_SETTINGS = ['ME', 'ENDPOINT', 'ISSUER', 'JWKS_URL', 'GITHUB_REPO', 'GITHUB_TOKEN', 'TIME_ZONE', 'MEDIA', 'IMAGES'];

class MicropubError extends Error {
  constructor(status, code, description) {
    super(description);
    this.status = status;
    this.code = code;
  }
}

const badRequest = (description) => new MicropubError(400, 'invalid_request', description);

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      if (error instanceof MicropubError) {
        return Response.json(
          { error: error.code, error_description: error.message },
          { status: error.status },
        );
      }
      console.error('Unexpected error:', error?.message);
      return Response.json(
        { error: 'server_error', error_description: 'Something went wrong. Nothing was posted.' },
        { status: 500 },
      );
    }
  },
};

async function handle(request, env) {
  const missing = REQUIRED_SETTINGS.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new MicropubError(500, 'server_error', `Not configured: ${missing.join(', ')}`);
  }

  const url = new URL(request.url);
  const headerToken = request.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (url.pathname === new URL(mediaEndpoint(env)).pathname) return handleUpload(request, headerToken, env);
  if (url.pathname !== new URL(env.ENDPOINT).pathname) {
    throw new MicropubError(404, 'not_found', 'Not found');
  }

  if (request.method === 'GET') {
    await authorize(headerToken, env);
    return answerQuery(url.searchParams, env);
  }
  if (request.method !== 'POST') {
    throw new MicropubError(405, 'invalid_request', 'Use GET or POST');
  }

  // Check a header token before reading the body, so strangers can't make us parse one.
  let claims = headerToken && (await authorize(headerToken, env));
  const { action, properties, bodyToken } = await readBody(request);

  // Quill sends the same token both ways. Two different tokens is an error.
  if (headerToken && bodyToken && headerToken !== bodyToken) {
    throw badRequest('Two different access tokens were sent');
  }
  claims ||= await authorize(bodyToken, env);

  if (action !== 'create') throw badRequest(`"${action}" is not supported yet`);
  requireScope(claims, 'create');

  const location = await createPost(properties, env);
  // Accepted, not Created: the page exists once the site has rebuilt, about a
  // minute from now.
  return new Response(null, { status: 202, headers: { Location: location } });
}

// https://micropub.spec.indieweb.org/#media-endpoint
async function handleUpload(request, token, env) {
  if (request.method !== 'POST') throw new MicropubError(405, 'invalid_request', 'Use POST');
  requireScope(await authorize(token, env), 'create', 'media');

  const tooLarge = new MicropubError(413, 'invalid_request', 'That photo is over 20 MB');
  // A little over, for what surrounds the file in the request.
  if (Number(request.headers.get('content-length')) > MAX_UPLOAD_BYTES + 10_000) throw tooLarge;
  const file = (await request.formData().catch(() => null))?.get('file');
  if (!file || typeof file === 'string') throw badRequest('Send the photo as a form field named "file"');
  if (file.size > MAX_UPLOAD_BYTES) throw tooLarge;

  try {
    return new Response(null, { status: 201, headers: { Location: await storePhoto(file, env) } });
  } catch (error) {
    if (error instanceof BadPhoto) throw badRequest(error.message);
    console.error('Could not store a photo:', error?.message);
    throw new MicropubError(502, 'server_error', 'The photo could not be stored. Try again.');
  }
}

const mediaEndpoint = (env) => new URL('/media', env.ENDPOINT).href;

// --- Access tokens ---------------------------------------------------------

const keySets = new Map();

function keySet(url) {
  if (!keySets.has(url)) keySets.set(url, createRemoteJWKSet(new URL(url)));
  return keySets.get(url);
}

const TOKEN_ERRORS = [
  errors.JWTClaimValidationFailed,
  errors.JWTExpired,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JWKSNoMatchingKey,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
];

// https://indiekey.id/docs/resource-servers
async function authorize(token, env) {
  if (!token) throw new MicropubError(401, 'unauthorized', 'No access token was sent');

  let claims;
  try {
    ({ payload: claims } = await jwtVerify(token, keySet(env.JWKS_URL), {
      algorithms: ['RS256'],
      typ: 'at+jwt',
      issuer: env.ISSUER,
      audience: env.ENDPOINT,
      requiredClaims: ['exp', 'me', 'scope'],
    }));
  } catch (error) {
    if (TOKEN_ERRORS.some((type) => error instanceof type)) {
      throw new MicropubError(401, 'invalid_token', 'The access token is not valid or has expired');
    }
    console.error('Could not fetch signing keys:', error?.message);
    throw new MicropubError(503, 'temporarily_unavailable', 'Could not check the access token. Try again.');
  }

  if (claims.me !== env.ME || typeof claims.scope !== 'string') {
    throw new MicropubError(403, 'forbidden', 'This token is for a different website');
  }
  return claims;
}

function requireScope(claims, ...anyOf) {
  const scopes = claims.scope.split(' ');
  if (!anyOf.some((scope) => scopes.includes(scope))) {
    throw new MicropubError(403, 'insufficient_scope', `This token does not have the "${anyOf[0]}" scope`);
  }
}

// --- Requests --------------------------------------------------------------

async function answerQuery(params, env) {
  const q = params.get('q');
  // Not part of Micropub. Our client uses it to tell when a post is up.
  if (q === 'live') return Response.json({ live: await isLive(params.get('url') ?? '', env) });
  if (q === 'config') return Response.json({ ...CONFIG, 'media-endpoint': mediaEndpoint(env) });
  if (q === 'channel') return Response.json({ channels: CONFIG.channels });
  if (Object.hasOwn(CONFIG, q)) return Response.json({ [q]: CONFIG[q] });
  throw badRequest(`The query "${q ?? ''}" is not supported`);
}

async function isLive(url, env) {
  const path = url.startsWith(env.ME) ? url.slice(env.ME.length) : '';
  if (!/^(notes|replies|articles|photos|prints|watched)\/[a-z0-9-]+\/$/.test(path)) throw badRequest('That is not the address of a post');
  const response = await fetch(url, { method: 'HEAD', redirect: 'manual' });
  return response.status === 200;
}

// Both body formats end up as { property: [values] }, the microformats2 shape.
async function readBody(request) {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
    throw new MicropubError(413, 'invalid_request', 'Too large. Send photos to the media endpoint.');
  }

  const type = request.headers.get('content-type') ?? '';
  if (type.includes('application/json')) return readJson(request);
  if (type.includes('application/x-www-form-urlencoded') || type.includes('multipart/form-data')) {
    return readForm(request);
  }
  throw badRequest('Send a form or JSON');
}

async function readJson(request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') throw badRequest('The JSON could not be read');

  const { action = 'create', access_token: bodyToken, type, properties = {} } = body;
  if (action === 'create' && type?.[0] !== 'h-entry') throw badRequest('Only h-entry posts are supported');
  if (!properties || Object.values(properties).some((values) => !Array.isArray(values))) {
    throw badRequest('Every property must be a list');
  }
  return { action, properties, bodyToken };
}

async function readForm(request) {
  const form = await request.formData().catch(() => null);
  if (!form) throw badRequest('The form could not be read');

  const properties = {};
  for (const [key, value] of form) {
    if (typeof value !== 'string') {
      if (value.size === 0) continue; // an empty file input
      throw badRequest('Send photos to the media endpoint first');
    }
    (properties[key.replace(/\[\]$/, '')] ??= []).push(value);
  }

  const { action: [action] = ['create'], access_token: [bodyToken] = [], h: [h] = ['entry'], ...rest } = properties;
  if (action === 'create' && h !== 'entry') throw badRequest('Only h=entry posts are supported');
  return { action, properties: rest, bodyToken };
}

// --- Posts -----------------------------------------------------------------

const KINDS = {
  note: { dir: 'notes', commit: 'Note' },
  reply: { dir: 'replies', commit: 'Reply' },
  article: { dir: 'articles', commit: 'Article' },
  photo: { dir: 'photos', commit: 'Photos' },
  print: { dir: 'prints', commit: 'Print' },
  watch: { dir: 'watched', commit: 'Watched' },
};
const ROOMS = { photos: 'photo', prints: 'print' };

async function createPost(properties, env) {
  const first = (name) => text(properties[name]?.[0]);

  const unsupported = UNSUPPORTED.find((name) => properties[name]?.some(Boolean));
  if (unsupported) throw badRequest(`"${unsupported}" is not supported yet`);
  if (first('post-status') === 'draft') throw badRequest('Drafts are not supported: this would publish');
  if (!['', 'public'].includes(first('visibility'))) throw badRequest('Only public posts are supported');

  const content = first('content');
  const photos = await readPhotos(properties, env);
  const watched = readWatched(properties['watch-of']?.[0]);
  if (!content && photos.length === 0 && !watched) throw badRequest('The post has no content');

  const replyTo = first('in-reply-to');
  if (replyTo && !/^https?:$/.test(URL.parse(replyTo)?.protocol)) throw badRequest('in-reply-to is not a web address');

  // Something watched is named by watch-of.
  const title = watched ? '' : first('name');
  const channel = first('mp-channel') || 'default';
  if (!CONFIG.channels.some(({ uid }) => uid === channel)) throw badRequest(`There is no channel called "${channel}"`);
  const room = ROOMS[channel];
  if (room && replyTo) throw badRequest('A reply can’t go in a gallery');
  if (watched && (replyTo || room)) throw badRequest('Something watched can’t also be a reply or a gallery');
  if (room && !title) throw badRequest('A gallery needs a title');
  if (room && photos.length === 0) throw badRequest('A gallery needs at least one photo');

  const kind = watched ? 'watch' : room ?? (replyTo ? 'reply' : title ? 'article' : 'note');
  const { dir, commit } = KINDS[kind];

  const published = first('published') ? new Date(first('published')) : new Date();
  if (Number.isNaN(published.getTime())) throw badRequest('published is not a date');
  const time = localTime(published, env.TIME_ZONE);

  const chosen = slugify(first('mp-slug') || (replyTo ? '' : title));
  if (title && !replyTo && !chosen) throw badRequest('The title has no letters or numbers to make an address from');
  // Second choice covers two posts in the same minute, or watching it again.
  let slugs = [`${kind}-${time.stamp}`, `${kind}-${time.stamp}${time.seconds}`];
  if (watched) {
    const slug = watchedSlug(watched) || slugs[0];
    slugs = [slug, `${slug}-${time.iso.slice(0, 10)}`];
  }
  if (chosen) slugs = [chosen];

  for (const slug of slugs) {
    const file = postFile({
      kind,
      slug,
      title,
      content,
      replyTo,
      watched,
      photos,
      date: time.iso,
      summary: first('summary'),
      categories: (properties.category ?? []).map(text).filter(Boolean),
      targets: (properties['mp-syndicate-to'] ?? []).map(text),
    });
    const path = `content/${dir}/${slug}.md`;
    if (
      (await commitFile(path, file, `${commit}: ${slug}`, env)) ||
      // The same post sent again, because the answer to the first try got lost.
      (await readFile(path, env)) === file
    ) {
      return `${env.ME}${dir}/${slug}/`;
    }
  }
  throw badRequest(`A post already exists at ${dir}/${slugs.at(-1)}`);
}

// An h-cite. _config/watched.js describes what is kept of it. h-cite has no words
// for "film" or "season", so category and season are our own.
function readWatched(cite) {
  if (!cite) return null;
  const first = (name) => text(cite.properties?.[name]?.[0]);
  const [title, medium, year, season, by, url, wikidata] =
    ['name', 'category', 'published', 'season', 'author', 'url', 'uid'].map(first);
  if (!title) throw badRequest('Send watch-of as an h-cite with a name');
  if (!['film', 'series'].includes(medium)) throw badRequest('watch-of needs the category "film" or "series"');
  if (year && !/^\d{4}$/.test(year)) throw badRequest('The year needs four digits');
  if (season && (medium !== 'series' || !/^[1-9]\d{0,2}$/.test(season))) throw badRequest('That is not a season of a series');
  if (url && !/^https?:$/.test(URL.parse(url)?.protocol)) throw badRequest('The url in watch-of is not a web address');
  if (wikidata && !/^Q\d+$/.test(wikidata)) throw badRequest('The uid in watch-of is not from Wikidata');
  return { medium, title, year, season, by, url, wikidata };
}

function watchedSlug({ title, year, season }) {
  const plain = title.normalize('NFD').replace(/\p{M}/gu, ''); // Amélie, not am-lie
  return slugify(plain) && slugify(`${plain} ${season ? `season ${season}` : year}`);
}

// Clients send a description as { value, alt }, or in a list beside the photos.
async function readPhotos(properties, env) {
  const alts = properties['mp-photo-alt'] ?? [];
  const photos = (properties.photo ?? []).map((photo, i) => ({ url: text(photo), alt: text(photo?.alt ?? alts[i]) }));
  return Promise.all(
    photos
      .filter(({ url }) => url)
      .map(async ({ url, alt }) => {
        const found = await findPhoto(url, env);
        if (!found) throw badRequest(`Send photos to the media endpoint first. This is not one of them: ${url}`);
        if (!alt) throw badRequest('Every photo needs alt text');
        return { ...found, alt };
      }),
  );
}

// JSON clients may send { html } or { value } for content, or a whole h-cite
// for in-reply-to.
function text(value) {
  if (typeof value === 'string') return value.trim();
  return text(value?.html ?? value?.value ?? value?.properties?.url?.[0] ?? '');
}

export function postFile({ kind, slug, title, content, replyTo, watched, photos, date, summary, categories, targets }) {
  // JSON strings are valid YAML, so any text is safe here.
  const yaml = JSON.stringify;
  const lines = [];

  // An article or a gallery.
  const titled = title && kind !== 'reply';
  if (titled) {
    lines.push(`title: ${yaml(title)}`);
    if (summary) lines.push(`excerpt: ${yaml(summary)}`);
  }
  lines.push(`date: ${date}`);
  if (kind === 'reply') lines.push(`in-reply-to: ${yaml(replyTo)}`);
  // Spelled out, as Eleventy would drop a date from the start of the slug.
  if (titled || watched) lines.push(`permalink: /${KINDS[kind].dir}/${slug}/`);

  if (watched) {
    const { medium, year, season, by, url, wikidata } = watched;
    lines.push('watched:', `  medium: ${medium}`, `  title: ${yaml(watched.title)}`);
    if (year) lines.push(`  year: ${year}`);
    if (season) lines.push(`  season: ${season}`);
    if (by) lines.push(`  by: ${yaml(by)}`);
    if (url) lines.push(`  url: ${yaml(url)}`);
    if (wikidata) lines.push(`  wikidata: ${wikidata}`);
  }

  const tags = kind === 'reply' ? categories : [kind, ...categories];
  if (tags.length > 0) lines.push('tags:', ...tags.map((tag) => `  - ${yaml(tag)}`));

  // The shape every photo on the site has: see _config/photos.js.
  if (photos.length > 0) lines.push('photos:');
  for (const { id, width, height, alt } of photos) {
    lines.push(`  - id: ${yaml(id)}`, `    width: ${width}`, `    height: ${height}`, `    alt: ${yaml(alt)}`);
  }

  if (kind === 'article') {
    // metagen writes these into attributes unescaped.
    lines.push('meta:', `  title: ${yaml(escapeHtml(title))}`);
    if (summary) lines.push(`  desc: ${yaml(escapeHtml(summary))}`);
  }

  // Markdown only: a stray {{ or {% typed on a phone would otherwise be run
  // as Nunjucks and fail the whole site's build.
  lines.push('templateEngineOverride: md');

  const anchors = [];
  // Replies are never federated (see article.njk).
  if (targets.includes(FEDIVERSE) && kind !== 'reply') {
    anchors.push(`<a class="u-bridgy-fed" href="${FEDIVERSE}" hidden="from-humans"></a>`);
  }
  if (targets.includes(BLUESKY)) anchors.push(`<a class="u-bridgy" href="${BLUESKY}"></a>`);

  return `---\n${lines.join('\n')}\n---\n\n${[content, anchors.join('\n')].filter(Boolean).join('\n\n')}\n`;
}

function escapeHtml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Matches scripts/new-note.js.
function slugify(value) {
  return value
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function localTime(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'longOffset',
    })
      .formatToParts(date)
      .map(({ type, value }) => [type, value]),
  );
  const { year, month, day, hour, minute, second } = parts;
  const offset = parts.timeZoneName.replace('GMT', '') || '+00:00';
  return {
    iso: `${year}-${month}-${day}T${hour}:${minute}:${second}${offset}`,
    stamp: `${year}-${month}-${day}-${hour}${minute}`,
    seconds: second,
  };
}

// --- GitHub ----------------------------------------------------------------

function github(path, env, { headers, ...init } = {}) {
  return fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      // Workers send no User-Agent, and GitHub answers 403 without one.
      'User-Agent': 'michaelbishop-micropub',
      ...headers,
    },
  });
}

async function readFile(path, env) {
  const response = await github(`${path}?ref=main`, env, { headers: { Accept: 'application/vnd.github.raw+json' } });
  return response.ok ? response.text() : null;
}

// True once committed, false if the file already exists.
async function commitFile(path, content, message, env) {
  const bytes = new TextEncoder().encode(content);
  const body = JSON.stringify({
    message,
    branch: 'main',
    content: btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')),
  });

  for (let attempt = 1; ; attempt++) {
    const response = await github(path, env, { method: 'PUT', body });
    if (response.ok) return true;

    const detail = (await response.text()).slice(0, 300);
    // Creating over an existing file fails because we sent no "sha" for it.
    if (response.status === 422 && detail.includes('sha')) return false;
    // main moved while GitHub was committing.
    if (response.status === 409 && attempt < 3) continue;

    console.error(`GitHub answered ${response.status}: ${detail}`);
    throw new MicropubError(502, 'server_error', `GitHub refused the post (${response.status}). Nothing was posted.`);
  }
}
