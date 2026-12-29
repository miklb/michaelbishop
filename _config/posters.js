/**
 * Covers for what's in content/watched/, and the pictures its links are shared
 * with, from TMDB, found by Wikidata number.
 *
 * Looked up in each build and shown from TMDB's own servers. Its terms allow
 * keeping what it says for six months at most, so nothing here goes in a post.
 * They also ask for the logo and notice at the foot of /watched/.
 *
 * No picture, no token, or no answer from TMDB: the entry goes without one.
 */

import Fetch from "@11ty/eleventy-fetch";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

const TOKEN = process.env.TMDB_TOKEN;
const WIDTHS = [185, 342, 500, 780]; // of the sizes TMDB makes

const warned = new Set();
function warn(message) {
    if (!warned.has(message)) console.warn(`[TMDB] ${message}`);
    warned.add(message);
}

function askTmdb(path) {
    return Fetch(`https://api.themoviedb.org/3${path}`, {
        type: "json",
        duration: "7d",
        fetchOptions: { headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" } },
    });
}

/** What TMDB has on an entry, given to `pick`, or null. */
async function look({ medium, wikidata } = {}, ask, pick) {
    if (!/^Q\d+$/.test(wikidata)) return null;
    if (ask === askTmdb && !TOKEN) {
        warn("TMDB_TOKEN is not set, so there are no covers or preview pictures");
        return null;
    }
    try {
        const found = await ask(`/find/${wikidata}?external_source=wikidata_id`);
        const title = (medium === "film" ? found.movie_results : found.tv_results)?.[0];
        return title ? await pick(title) : null;
    } catch (error) {
        warn(`Nothing for ${wikidata}: ${error.message}`);
        return null;
    }
}

/** TMDB's name for the cover, like /abc.jpg, or null. A season has its own. */
export const findPoster = (watched, ask = askTmdb) =>
    look(watched, ask, async (title) => {
        const { season } = watched;
        // Not every season is there.
        const numbered = season && (await ask(`/tv/${title.id}/season/${season}`).catch(() => null));
        return numbered?.poster_path || title.poster_path || null;
    });

/**
 * The address of a wide picture for link previews, or null: the best liked one
 * with the title on it, or else the plain one TMDB itself uses. They are 16:9,
 * so a preview trims a little from the top and bottom.
 */
export const findPreview = (watched, ask = askTmdb) =>
    look(watched, ask, async (title) => {
        const kind = watched.medium === "film" ? "movie" : "tv";
        const images = await ask(`/${kind}/${title.id}/images?include_image_language=en`).catch(() => null);
        const path = images?.backdrops?.[0]?.file_path || title.backdrop_path;
        return path ? `https://image.tmdb.org/t/p/w1280${path}` : null;
    });

/** `sizes` says how wide it is shown, as in HTML. The title is always beside it, so it has no alt text. */
export function posterHtml(path, sizes) {
    const url = (width) => `https://image.tmdb.org/t/p/w${width}${path}`;
    const srcset = WIDTHS.map((width) => `${url(width)} ${width}w`).join(", ");
    // eleventy:ignore, or the image plugin would download it and serve a copy.
    return `<img class="poster" src="${url(342)}" srcset="${srcset}" sizes="${sizes}" width="342" height="513" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" eleventy:ignore>`;
}

export default function (eleventyConfig) {
    eleventyConfig.addFilter("posterHtml", posterHtml);
}
