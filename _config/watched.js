/**
 * Films and series watched, in content/watched/.
 *
 *   watched:
 *     medium: series           or film
 *     title: "Slow Horses"
 *     year: 2022               when it came out, or was first shown
 *     season: 4                series only
 *     by: "Michael Mann"       a film's directors, or a series' creators
 *     url: "https://…"         where to read about it
 *     wikidata: Q104880809
 *
 * Only medium and title are always there. The rest comes from Wikidata, which
 * is free to keep: micropub/client/lookup.js. Its number leads to every other
 * database's, should the site ever show posters.
 */

const escapeHtml = (value) =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** What tells it from others with the same title. */
const which = ({ year, season }) => (season ? `, season ${season}` : year ? ` (${year})` : '');

/** Heat (1995), or Slow Horses, season 4 */
export const watchedName = (watched) => `${watched.title}${which(watched)}`;

/** Film · 1995 · Michael Mann. Not the year beside a season: it is the series' first. */
export const watchedFacts = ({ medium, year, season, by }) =>
    [medium === 'film' ? 'Film' : 'Series', !season && year, by].filter(Boolean).join(' · ');

/** The name as a citation, linked to where it is described. */
export function watchedCite(watched) {
    const { title, url } = watched;
    const name = url
        ? `<a class="u-url p-name" href="${escapeHtml(url)}">${escapeHtml(title)}</a>`
        : `<span class="p-name">${escapeHtml(title)}</span>`;
    return `<cite class="u-watch-of h-cite">${name}</cite>${which(watched)}`;
}

/**
 * Nothing was said about it, so it is a line in the catalogue and not a post:
 * it stays out of the log and the feed.
 */
export function isCatalogueOnly({ data }) {
    if (!data.watched || data.photos?.length) return false;
    return !data.page.rawInput.replace(/<a class="u-bridgy[^>]*><\/a>/g, '').trim();
}

export default function (eleventyConfig) {
    eleventyConfig.addFilter('watchedName', watchedName);
    eleventyConfig.addFilter('watchedFacts', watchedFacts);
    eleventyConfig.addFilter('watchedCite', watchedCite);
    eleventyConfig.addFilter('isCatalogueOnly', isCatalogueOnly);
}
