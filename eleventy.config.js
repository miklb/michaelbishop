
import { InputPathToUrlTransformPlugin, HtmlBasePlugin } from "@11ty/eleventy";
import { feedPlugin } from "@11ty/eleventy-plugin-rss";
import pluginSyntaxHighlight from "@11ty/eleventy-plugin-syntaxhighlight";
import pluginNavigation from "@11ty/eleventy-navigation";
import { eleventyImageTransformPlugin } from "@11ty/eleventy-img";
import Image from "@11ty/eleventy-img";
import fontAwesomePlugin from "@11ty/font-awesome";
import markdownIt from "markdown-it";
import markdownItFootnote from "markdown-it-footnote";
import metagen from 'eleventy-plugin-metagen';

import pluginFilters from "./_config/filters.js";
import pluginMentions from "./_config/mentions.js";
import pluginPhotos from "./_config/photos.js";
import pluginUnfurl, { processUnfurlForRSS } from "./_config/unfurl.js";

// Add markdown-it configuration with footnotes
const markdownItOptions = {
    html: true,
    breaks: true,
    linkify: true,
    typographer: true,
};

const markdownLib = markdownIt(markdownItOptions).use(markdownItFootnote);

// Safe image shortcode with error handling for eleventy-img
async function safeImageShortcode(src, alt = "", sizes = "100vw", options = {}) {
    try {
        const metadata = await Image(src, {
            widths: [300, 600, 900],
            formats: ["avif", "webp", "jpeg"],
            outputDir: "_site/assets/img",
            urlPath: "/assets/img/",
            ...options
        });

        const imageAttributes = {
            alt,
            sizes,
            loading: "lazy",
            decoding: "async",
            "eleventy:ignore": "" // Prevent transform plugin from re-processing
        };

        // Generate picture element with responsive images
        return Image.generateHTML(metadata, imageAttributes);
    } catch (err) {
        console.warn(`[eleventy-img] Failed to process image: ${src}`, err.message || err);
        // Return Font Awesome music icon as fallback for failed remote images
        return `<div class="image-fallback" aria-label="${alt}"><i class="fa-solid fa-compact-disc" style="font-size: 3rem; color: #999;"></i></div>`;
    }
}

export default async function(eleventyConfig) {

    // Social cards are generated from post frontmatter, so run them as part of
    // every build — including `--serve`, where only Eleventy used to run and an
    // edited title or excerpt silently left a stale card behind. The manifest
    // in scripts/ makes this a no-op when nothing changed.
    eleventyConfig.on("eleventy.before", async () => {
        const { generateOgImages } = await import("./scripts/generate-og-images.js");
        await generateOgImages();
    });



    // Set markdown library
    eleventyConfig.setLibrary("md", markdownLib);
    
    // Create a collection for RSS feed that only includes content posts (not pages/archives)
    eleventyConfig.addCollection("feedContent", function(collectionApi) {
        return collectionApi.getAll()
            .filter(item => {
                // Exclude navigation pages and archives
                return !item.data.eleventyNavigation && !item.inputPath.includes("/archives.html");
            })
            // Oldest first: the feed plugin's template applies `| reverse`,
            // so ascending here is what lands newest-first in feed.xml.
            .sort((a, b) => a.date - b.date);
    });
    
    // Create a collection for archives page that excludes navigation pages and generated files
    eleventyConfig.addCollection("archivePosts", function(collectionApi) {
        return collectionApi.getAll()
            .filter(item => {
                // Only include markdown/html content posts (notes, articles)
                // Exclude: navigation pages, generated files (feed.xml, robots.txt, manifest), archives.html itself
                const isNavPage = item.data.eleventyNavigation;
                const isArchivesPage = item.inputPath.includes("/archives.html");
                // outputPath is `false` for any item with `permalink: false`,
                // so test it before calling string methods on it.
                const outputPath = typeof item.outputPath === "string" ? item.outputPath : "";
                const isGeneratedFile = item.inputPath.includes("/public/") ||
                                       outputPath.endsWith(".xml") ||
                                       outputPath.endsWith(".txt") ||
                                       outputPath.endsWith(".webmanifest");
                
                return !isNavPage && !isArchivesPage && !isGeneratedFile;
            })
            .sort((a, b) => {
                // Sort by date, newest first
                return b.date - a.date;
            });
    });

    // Room collections, scoped by directory rather than by tag. An implicit
    // tag collection would be wrong here: `photo` is already a frontmatter tag
    // on an older note, so collections.photo is not "the photos room".
    // prints/photos are built but not shipped yet — their rooms, nav entries
    // and content are held back until there is work to put in them. Re-adding
    // "prints"/"photos" here and restoring content/pages/{prints,photos}.md
    // turns them back on; see REDESIGN-NOTES.md.
    for (const kind of ["articles"]) {
        eleventyConfig.addCollection(kind, function(collectionApi) {
            return collectionApi.getFilteredByGlob(`./content/${kind}/*.md`)
                .sort((a, b) => b.date - a.date);
        });
    }

    // Copy the contents of the `public` folder to the output folder
    // For example, `./public/css/` ends up in `_site/css/`
    eleventyConfig .addPassthroughCopy({
            "./public/": "/"
        })
        // Print and photo masters are served as-is at /img/<kind>/ so that
        // `meta.img` (the OG card) has a real URL to point at — the transform
        // plugin only rewrites <img> tags in HTML, it can't give frontmatter a
        // hashed derivative path. Scoped to these two directories on purpose:
        // the rest of content/img/ holds older originals that still carry
        // camera EXIF, and those are referenced via the transform (which
        // strips metadata) rather than served directly.
        .addPassthroughCopy({
            "./content/img/prints/": "/img/prints/",
            "./content/img/photos/": "/img/photos/"
        })
        .addPassthroughCopy("./content/feed/pretty-atom-feed.xsl");

    // Official plugins
    eleventyConfig.addPlugin(pluginSyntaxHighlight, {
        preAttributes: { tabindex: 0 }
    });
    eleventyConfig.addPlugin(fontAwesomePlugin);
    eleventyConfig.addPlugin(metagen);
    eleventyConfig.addPlugin(pluginNavigation);
    eleventyConfig.addPlugin(HtmlBasePlugin);
    eleventyConfig.addPlugin(InputPathToUrlTransformPlugin);
    eleventyConfig.addPlugin(feedPlugin, {
        type: "atom", // or "rss", "json"
        outputPath: "/feed.xml",
        stylesheet: "pretty-atom-feed.xsl",
        collection: {
            name: "feedContent",  // Use custom collection instead of "all"
            limit: 0,
        },
        metadata: {
            language: "en",
            title: "Bytes of Michael Bishop",
            subtitle: "Full content feed for Michael Bishop's web log.",
            base: "https://michaelbishop.me/",
            author: {
                name: "Michael Bishop",
            }
        }
    });
    
    // Transform RSS feed content to apply unfurl for simple text links
    eleventyConfig.addTransform("unfurlRssLinks", async function(content) {
        // Only process the RSS feed file
        if (this.page.outputPath && this.page.outputPath.endsWith("/feed.xml")) {
            return await processUnfurlForRSS(content);
        }
        return content;
    });

    // Image optimization: https://www.11ty.dev/docs/plugins/image/#eleventy-transform
    eleventyConfig.addPlugin(eleventyImageTransformPlugin, {
        // File extensions to process in _site folder
        extensions: "html",

        // Output formats for each image.
        formats: ["avif", "webp", "auto"],
        urlPath: "/assets/img/",

        // Explicit widths. Without this, eleventy-img falls back to ["auto"] —
        // a single output per format at the original pixel width, so a phone
        // photo ships a 4032px AVIF. No "auto" entry: these cap the largest
        // derivative, and eleventy-img never upscales past the original.
        widths: [400, 800, 1200, 1800],

        defaultAttributes: {
            // e.g. <img loading decoding> assigned on the HTML tag will override these values.
            loading: "lazy",
            decoding: "async",
        },

        // Skip images that fail (e.g. remote 404s) instead of erroring the build
        failOnError: false,

        sharpOptions: {
            failOnError: false
        }
    });

    // Add safe image shortcode with error handling
    eleventyConfig.addAsyncShortcode("image", safeImageShortcode);
    eleventyConfig.addAsyncShortcode("img", safeImageShortcode);

	eleventyConfig.addPlugin(pluginFilters);
	eleventyConfig.addPlugin(pluginUnfurl);
	eleventyConfig.addPlugin(pluginPhotos);
	eleventyConfig.addPlugin(pluginMentions);

    // Stamp the deployed commit so CI can tell when a new build is actually
    // serving. A changed post's URL returns 200 from the *previous* build
    // during the deploy window, so syndication must compare commit SHAs, not
    // poll for a 200 (see .github/workflows/syndicate.yml).
    eleventyConfig.on("eleventy.after", async ({ dir }) => {
        const { execSync } = await import("node:child_process");
        const { writeFile } = await import("node:fs/promises");
        let sha = process.env.WORKERS_CI_COMMIT_SHA || "";
        if (!sha) {
            try {
                sha = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
            } catch {
                sha = "unknown";
            }
        }
        await writeFile(`${dir.output}/build-info.json`, JSON.stringify({ sha }));
    });
}

export const config = {
    templateFormats: [
        "md",
		"njk",
		"html",
		"liquid",
		"11ty.js",
    ],

    markdownTemplateEngine: "njk",
    htmlTemplateEngine: "njk",

    dir: {
        input: "content",
        includes: "../_includes",
        data: "../_data",
        output: "_site"
    },
};