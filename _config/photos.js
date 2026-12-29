/**
 * Photos, in one shape for every kind of post, galleries included.
 *
 *   photos:
 *     - id: "3f9a0c…"      a folder in the michaelbishop-media bucket (R2)
 *       width: 2400
 *       height: 1800
 *       alt: "What it shows"      required: the build stops without it
 *
 * Each folder holds full.jpg and one WebP for every WIDTHS entry narrower than
 * the photo. micropub/media.js makes them once, at upload. The build only
 * writes their addresses, so a gallery of hundreds costs it nothing.
 *
 * This file is also bundled into the Micropub Worker: no Node imports here.
 */

export const MEDIA_URL = 'https://media.michaelbishop.me/';

/** Adding a width means making that size for the photos already in the bucket. */
export const WIDTHS = [400, 800, 1200, 1800];

export const smallerWidths = (width) => WIDTHS.filter((w) => w < width);
export const fullUrl = (id) => `${MEDIA_URL}${id}/full.jpg`;

const escapeHtml = (value) =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** One photo. `sizes` says how wide it is shown, as in HTML. */
export function photoHtml({ id, width, height, alt }, sizes) {
    if (!alt?.trim()) throw new Error(`Photo ${id} has no alt text`);
    const srcset = [
        ...smallerWidths(width).map((w) => `${MEDIA_URL}${id}/${w}.webp ${w}w`),
        `${fullUrl(id)} ${width}w`,
    ].join(', ');
    // --ratio lets CSS set rows of equal height without cropping: see photos.css.
    // eleventy:ignore, or the image plugin would download and resize it again.
    return `<img class="u-photo" src="${fullUrl(id)}" srcset="${srcset}" sizes="${sizes}" width="${width}" height="${height}" alt="${escapeHtml(alt)}" style="--ratio:${(width / height).toFixed(4)}" loading="lazy" decoding="async" eleventy:ignore>`;
}

/** All of a post's photos. */
export function photosHtml(photos) {
    const sizes = photos.length === 1 ? '(min-width: 55rem) 52rem, 92vw' : '(min-width: 55rem) 26rem, 46vw';
    return `<div class="photos">${photos.map((photo) => photoHtml(photo, sizes)).join('')}</div>`;
}

export default function (eleventyConfig) {
    // Added to the post's own content, so its page, the home page, the archive
    // and the feed all show them.
    eleventyConfig.addPreprocessor('photos', 'md', (data, content) =>
        data.photos?.length ? `${content.trimEnd()}\n\n${photosHtml(data.photos)}\n` : content,
    );

    // For the hidden copy Bridgy takes its text from: it already has the photos
    // from the visible one, and would post them twice.
    eleventyConfig.addFilter('stripPhotos', (content) =>
        content?.replace(/<div class="photos">.*?<\/div>/gs, '').trimEnd(),
    );
}
