/**
 * Covers for what's in content/watched/, from TMDB, found by Wikidata number.
 *
 * Looked up in each build and shown from TMDB's own servers. Its terms allow
 * keeping what it says for six months at most, so nothing here goes in a post.
 * They also ask for the logo and notice at the foot of /watched/.
 *
 * No cover, no token, or no answer from TMDB: the entry is shown without one.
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

/** TMDB's name for the cover, like /abc.jpg, or null. A season has its own. */
export async function findPoster({ medium, season, wikidata } = {}, ask = askTmdb) {
    if (!/^Q\d+$/.test(wikidata)) return null;
    if (ask === askTmdb && !TOKEN) {
        warn("TMDB_TOKEN is not set, so there are no covers");
        return null;
    }
    try {
        const found = await ask(`/find/${wikidata}?external_source=wikidata_id`);
        const title = (medium === "film" ? found.movie_results : found.tv_results)?.[0];
        if (!title) return null;
        // Not every season is there.
        const numbered = season && (await ask(`/tv/${title.id}/season/${season}`).catch(() => null));
        return numbered?.poster_path || title.poster_path || null;
    } catch (error) {
        warn(`No cover for ${wikidata}: ${error.message}`);
        return null;
    }
}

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
