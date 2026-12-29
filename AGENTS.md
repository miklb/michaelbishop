# michaelbishop.me — project guidance

Personal blog and IndieWeb home. 11ty v3 static site served on **Cloudflare
Workers Static Assets** (not Pages, not Netlify). This file is canonical for this
repo and overrides any global agent instructions (`~/.agents/AGENTS.md`,
`~/.claude/CLAUDE.md`; the Tampa Monitor conventions there do **not** apply here).

## Stack

- **11ty v3**, ESM, **Nunjucks** templates. Input `content/`, output `_site/`,
  includes/layouts in `_includes/`. Config in `eleventy.config.js` + `_config/`.
- **Cloudflare Workers** via `wrangler` (`wrangler.jsonc`). Currently
  **assets-only** (no Worker entry point) — `not_found_handling: "404-page"`
  serves `_site/404.html`.
- **Node is pinned to 26** (`.nvmrc`, `engines`). Track **bleeding-edge 11ty** —
  upgrading 11ty is welcome; if a dep blocks a Node/11ty bump, replace the dep,
  don't pin back.
- CSS via PostCSS (`postcss-preset-env`, `cssnano`). OG card images generated at
  build time.

### Social cards are committed assets

`scripts/generate-og-images.js` draws each article's card from its title and
excerpt and writes `public/assets/img/og/og-<slug>.png`, plus `og-default.png`,
the site card that `_data/meta.json` points everything else at (notes, replies,
pages). Notes get their `<title>`/`og:title`/description from their own text in
`content/content.11tydata.js`, not a drawn card. It runs from an
`eleventy.before` hook, so `npm start` and `npm run build` both refresh them,
keyed on a fingerprint of (title, excerpt) in `scripts/.og-manifest.json`.

**On CI it ships what is in git** and only draws a card that is missing.
Canvas rasterises text differently on Linux, so regenerating on the builder
produces a byte-different PNG from the committed one even when it looks
identical — which churns the etag on every deploy and leaves the live cards
drifting from every committed version. Commit the PNG with the post.

### Don't reintroduce `node-canvas`

OG images (`scripts/generate-og-images.js`) use **`@napi-rs/canvas`**, not the
`canvas` package. `node-canvas` ships native binaries tied to the Node ABI and
breaks on new Node releases (`ERR_DLOPEN_FAILED` on Node 26). `@napi-rs/canvas`
ships N-API prebuilds that are ABI-stable across Node versions — that's what lets
us pin Node 26 and stay current. Same API surface (`createCanvas`, `loadImage`,
`ctx.*`, `toBuffer`). If you ever need richer text/SVG, prefer `satori`+`resvg`
over going back to `node-canvas`.

## Posting model (how content goes live)

Git-based: write markdown → commit to `main` → **Cloudflare Workers Builds**
(native Git integration) runs `npm run build` and `wrangler deploy` →
`.github/workflows/syndicate.yml` syndicates to Bridgy.

- **Local posting**: `npm run note -- "slug"` scaffolds a note and opens it in
  VS Code; `npm run post` commits everything under `content/` and pushes. Both
  are also VS Code tasks ("New note", "Publish post").
- **QuickPost** (`app/`): native SwiftUI menu bar app for notes + replies —
  writes the file, commits just it, rebase-pushes to `main`. Its templates in
  `app/Sources/QuickPost/PostService.swift` must stay in sync with
  `scripts/new-note.js` and the Bridgy link conventions; build with
  `app/build.sh` (CLT only, no Xcode). See `app/README.md`.
- **Micropub** (`micropub/`): a separate Worker, `michaelbishop-micropub`, that
  commits notes, replies, articles, galleries and things watched to `main` from any
  Micropub client.
  Create only: edits and deletes are refused. It writes the same files as
  QuickPost and `scripts/new-article.js`, so keep all of them in sync.
  Tests: `npm run test:micropub`. Workers Builds does not deploy it; use
  `npm run deploy:micropub`.
  - Sign-in is **IndieKey** (indieauth.com is deprecated). The Worker verifies
    IndieKey's signed tokens itself, so `ENDPOINT` in `micropub/wrangler.jsonc`
    must equal the home page's `rel="micropub"` link exactly, and `ISSUER` must
    match its `rel="indieauth-metadata"` link. A test checks both.
  - Secret: `GITHUB_TOKEN` (fine-grained, this repo only, Contents read/write):
    `npx wrangler secret put GITHUB_TOKEN --config micropub/wrangler.jsonc`.
  - `micropub/client/` is our own client for the phone, at
    <https://micropub.michaelbishop.me/>: plain HTML, CSS and JS, no build step.
    Everything in it is public, so its tests are in `micropub/client.test.js`.
    Refresh tokens work once, and IndieKey revokes the sign-in if one is reused:
    only `accessToken()` in `auth.js` may refresh.
  - A create answers 202, not 201: the page exists about a minute later. The
    client polls `q=live&url=…`, our own addition to Micropub, to know when.
  - `mp-channel` picks where a post goes: `photos` or `prints` makes a gallery,
    which needs a title and a photo. Leave it out and photos stay in a note.
  - It doesn't use `@benjifs/micropub`, which can't verify those tokens, logs
    request bodies, and sends no `User-Agent`, which GitHub rejects from Workers.
- **Photos** have one shape for every post type, galleries included: a
  `photos:` list of `id`, `width`, `height` and `alt`, described in
  `_config/photos.js`, which also renders them. The files are in the R2 bucket
  `michaelbishop-media`, public at `media.michaelbishop.me`, never in this repo.
  - `storePhoto()` in `micropub/media.js` makes every size once, at upload, and
    the build only writes addresses. Anything that adds photos (an Apple Photos
    importer, say) should go through it, or through the Worker's `/media`.
  - **Alt text is required**: the client, the Worker and the build all refuse a
    photo without it. It reaches Bluesky and the fediverse through the `alt` of
    each `u-photo`. Bridgy posts the first four photos to Bluesky.
  - `storePhoto()` strips location and camera data itself, whatever sent it.
- **Galleries** are posts in `content/photos/` or `content/prints/`, listed at
  `/photos/` and `/prints/`. A single print is a gallery of one. A room joins the
  menu when it has its first post (`_includes/header.njk`), and the first photo
  is the cover. `public/assets/js/photos.js` opens photos large.
  - A gallery given a date of its own is older work, so it gets no Bridgy links
    and stays on the site: Bridgy Fed ignores posts more than two weeks old.
  - With more than four photos, the Bluesky post links back to the gallery.
- **Watched** is films and series, in `content/watched/`, listed at `/watched/`.
  The shape is described in `_config/watched.js`.
  - With no words and no photos, an entry is only a line in that list. Say
    something about it and it is a post like any other: in the log and the feed,
    with the Bluesky and fediverse switches (`isCatalogueOnly()`).
  - `micropub/client/lookup.js` looks titles up on **Wikidata**, from the phone.
    It needs no key and its data is CC0, so it can be kept.
  - **Covers** are TMDB's, as Wikidata has none: `_config/posters.js` finds them
    in each build by the entry's Wikidata number, and pages load them from TMDB.
    Don't write what TMDB says into a post: it may be kept for six months at
    most. Its logo and notice at the foot of `/watched/` are part of the terms.
    An entry typed in by hand has no Wikidata number, so no cover.
  - **Link previews** use TMDB's wide artwork with the title on it, or else
    without, or else the site card. The post's own photo comes before all three.
    Don't draw on TMDB's pictures or put them in a card: its terms forbid it.
  - The client sends it as Micropub `watch-of`, an `h-cite`, with `category`
    (`film` or `series`) and `season` added. Watching something again makes a
    second post, with the date in its address.
- **Dates must be explicit in frontmatter.** Workers Builds uses a shallow
  clone, so 11ty's `"git Created"` / `"git Last Modified"` silently resolve to
  build time in production (every post dated "today"). The `"git Created"`
  defaults in `content/*/*.json` are a local-only fallback — every committed
  post carries a real `date:`, the note scaffolder and snippets stamp one, and
  never rely on git dates for anything user-visible.
- **Dates are shown in Tampa's time zone**, by the `readableDate` filter, as most
  posts are made in the evening, when UTC is already on the next day. A `date:`
  with no time is shown as written. `dt-published` stays a full UTC timestamp:
  Bridgy uses it.
- **Post types**: `content/notes/`, `content/replies/`, `content/articles/`,
  `content/photos/`, `content/prints/`, `content/watched/`.
  Microformats2 (`h-entry`) + Bridgy Fed / Bridgy Bluesky. Reply context and
  Bridgy content-separation live in `_includes/layouts/article.njk`
  (see `PORTING-GUIDE.md`).
  Everything inside `e-content` reaches the fediverse as written: Mastodon drops
  `style`, so nothing hidden belongs in there.
- **Embeds**: a bare URL alone in its own paragraph is replaced at build time
  by `_config/unfurl.js`. A **bsky.app post link becomes a real post embed**
  (author, text, images, timestamp) fetched through the public AT Protocol
  API — no third-party script. Anything else becomes an OG unfurl card, as
  does a Bluesky link mid-sentence (block content can't sit inside a `<p>`).
  Neither carries `h-cite` for bsky.app URLs: that would make granary
  syndicate the post as a quote post and notify the quoted author.
- **Mentions**: `_config/mentions.js` links a bare `@handle.com` to that person's
  Bluesky profile by DID, and Bridgy turns the link into a real mention. Keep the
  DID in the link: from a handle, Bridgy has to look it up while posting, and if
  that fails it posts plain text without an error.
- **Syndication**: `scripts/send-webmentions.js` (`npm run webmention`) sends
  webmentions to Bridgy and writes captured syndication URLs back to frontmatter.
  CI passes **changed files as args** to scope it to new posts; run with no args
  for a recent-posts scan (handy for backfill).
  Bridgy Fed goes last, once the page has answered for a minute without a miss:
  it never reports a failed fetch, and takes a 404 to mean the post was deleted.
- Captured syndication URLs are committed back with `[skip ci]` to avoid a
  rebuild loop.

## Deploy / preview

Deploys run on **Cloudflare Workers Builds** (dashboard → the `michaelbishop`
Worker → Builds), triggered by pushes to `main`. Build command **must** be
`npm run build` (the `_site/` output is gitignored, so it doesn't exist until the
build runs); deploy command is `npx wrangler deploy`, reading `wrangler.jsonc`;
version command `npx wrangler versions upload` (branch/PR previews).
**No GitHub `CF_*` secrets** — the GitHub App connection authenticates builds.

### Build-time secrets (Workers Builds)

These are consumed by Node during `npm run build` (11ty `_data/` fetches), **not**
by the runtime Worker — set them as **Build variables and secrets** in Workers
Builds, not as Worker runtime secrets. Locally they live in the gitignored `.env`.

| Name | Used by | Purpose |
| --- | --- | --- |
| `LFM_API_KEY` | `_data/lastfm.js` | LastFM listening data on `/listening.html` |
| `WEBMENTION_IO_TOKEN` | `_data/webmentions.js` | webmention.io counts/data on posts |
| `TMDB_TOKEN` | `_config/posters.js` | Covers and link previews of films and series (TMDB's API Read Access Token) |

If a Workers Build runs without one, they behave differently:

- `LFM_API_KEY` missing or rejected: the build still succeeds, but the listening
  data silently disappears from the live site.
- `TMDB_TOKEN` missing or rejected: the build still succeeds, without covers or their link previews.
- `WEBMENTION_IO_TOKEN` missing or rejected: the build **fails** (401 from
  webmention.io), so nothing deploys and the live site stays on the last version.

Re-trigger a build after the secrets are set.

This site is **Workers, not Pages**. For local checks:

```bash
npm run build && npx wrangler deploy           # manual production deploy
npm run build && npx wrangler versions upload  # preview URL (no traffic)
npm run dev:cf                                  # 11ty watch + wrangler dev
```

## Deferred / future direction

- **`/admin` posting UI on a Worker** — scaffolding exists (`src/worker.js`,
  `src/handlers/*`, `content/pages/admin/`) but is **not** wired into the
  static deploy. QuickPost covers the desktop and `micropub/` the phone, photos
  included, so little is left of this phase. Full plan:
  `CLOUDFLARE-WORKERS-PORT.md` (Phases 2–5: Worker entry, R2 uploads, CF Access,
  cron webmentions). `functions/api/` is dead code copy-pasted from
  `poynor-agenda-review` (a Pages Functions pattern this Workers site won't
  use) — reference only, don't build on it.
- **Bluesky link-card thumbnails** — note-body unfurl cards carry
  `u-quotation-of h-cite` microformats that Bridgy turns into
  `app.bsky.embed.external` (title + description work). Thumbnails are blocked
  upstream: granary doesn't upload images nested in cited attachments
  (snarfed/granary#1195). No site-side fix — an entry-level `u-photo` would
  *replace* the card with an image post (embed precedence in granary's
  `from_as1`). When #1195 lands, thumbnails start working with no changes here.
- **Content backfill** — importing/normalizing older posts.
- **An Apple Photos importer**, only if picking photos in the client proves too
  slow for big albums. It should send them through the Worker's `/media`.

