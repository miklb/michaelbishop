import { DateTime } from "luxon";

// Where the posts are written. In UTC, an evening there is already tomorrow.
const HOME_ZONE = "America/New_York";
const DAY = 24 * 60 * 60 * 1000;

export default function(eleventyConfig) {
    // The date a reader sees. `date: 2026-12-28`, with no time, reaches us as
    // midnight UTC, which is still the 27th in Tampa, so exact midnight UTC is
    // taken as a date and not a moment. That makes a time typed as exactly
    // 19:00:00 (20:00:00 in summer) show the next day: give it a second.
	eleventyConfig.addFilter("readableDate", (dateObj, format = "dd LLLL yyyy") => {
        const zone = Number(dateObj) % DAY === 0 ? "utc" : HOME_ZONE;
        return DateTime.fromJSDate(dateObj, { zone }).toFormat(format);
    });

    // Full timestamp, not just the date. This feeds every dt-published, and
    // Bridgy passes it through as the Bluesky post's createdAt: a date-only
    // value became midnight UTC, i.e. the previous evening in US time.
    eleventyConfig.addFilter("htmlDateString", (dateObj) => {
        return DateTime.fromJSDate(dateObj, { zone: "utc" }).toISO({ suppressMilliseconds: true });
    });

	// Get the first `n` elements of a collection.
	eleventyConfig.addFilter("head", (array, n) => {
		if(!Array.isArray(array) || array.length === 0) {
			return [];
		}
		if( n < 0 ) {
			return array.slice(n);
		}

		return array.slice(0, n);
	});

	// Return the smallest number argument
	eleventyConfig.addFilter("min", (...numbers) => {
		return Math.min.apply(null, numbers);
	});

	// Return the keys used in an object
	eleventyConfig.addFilter("getKeys", target => {
		return Object.keys(target);
	});

	eleventyConfig.addFilter("filterTagList", function filterTagList(tags) {
		return (tags || []).filter(tag => ["all", "posts"].indexOf(tag) === -1);
	});

	eleventyConfig.addFilter("stripAutoLinks", function(content) {
		if (!content) return content;
		return content.replace(/<a href="(https?:\/\/[^"]+)">\1<\/a>/g, '$1');
	});

	// For the hidden e-bridgy-*-content overrides: the empty Bridgy anchors
	// render as a trailing empty paragraph, which Bridgy converts to "\n\n\n"
	// at the end of the syndicated post text. The anchors must stay in the
	// visible e-content (webmention validity) — only the override copy is
	// stripped.
	eleventyConfig.addFilter("stripBridgyLinks", function(content) {
		if (!content) return content;
		return content
			.replace(/<a class="u-bridgy[^"]*"[^>]*>\s*<\/a>/g, '')
			.replace(/<p>(?:\s|<br\s*\/?>)*<\/p>/g, '')
			.trimEnd();
	});

	// Nunjucks equivalents for Liquid array filters
	eleventyConfig.addFilter("where", (array, key, value) => {
		if (!Array.isArray(array)) return [];
		return array.filter(item => item[key] === value);
	});

	eleventyConfig.addFilter("uniq", (array) => {
		if (!Array.isArray(array)) return [];
		return [...new Map(array.map(item => [JSON.stringify(item), item])).values()];
	});

	eleventyConfig.addFilter("size", (value) => {
		if (Array.isArray(value)) return value.length;
		if (typeof value === 'string') return value.length;
		return 0;
	});

	eleventyConfig.addFilter("concat", (a, b) => {
		if (!Array.isArray(a)) a = [];
		if (!Array.isArray(b)) b = [];
		return [...a, ...b];
	});

	eleventyConfig.addFilter("uniqueByKey", (array, key) => {
		if (!Array.isArray(array)) return [];
		const seen = new Set();
		return array.filter(item => {
			const val = item[key];
			if (seen.has(val)) return false;
			seen.add(val);
			return true;
		});
	});

	eleventyConfig.addFilter("date", (dateStr, format = "LLL dd, yyyy") => {
		if (!dateStr) return '';
		const dt = typeof dateStr === 'string'
			? DateTime.fromISO(dateStr, { zone: "utc" })
			: DateTime.fromJSDate(dateStr, { zone: "utc" });
		// Map common strftime-style tokens to Luxon
		const luxonFormat = format
			.replace(/%a/g, 'EEE')
			.replace(/%b/g, 'MMM')
			.replace(/%d/g, 'dd')
			.replace(/%Y/g, 'yyyy')
			.replace(/%B/g, 'LLLL');
		return dt.toFormat(luxonFormat);
	});

};
