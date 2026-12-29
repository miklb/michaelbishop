import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

// `@handle.com` in a post becomes a link to that person's Bluesky profile, on
// the site and as a real mention in the syndicated copy.
//
// Bridgy will turn a bare @handle into a mention by itself, but it looks the
// handle up while it is posting, and if that one request fails it posts plain
// text and says nothing. A profile link that holds the DID needs no lookup, so
// the lookup happens here instead, where it can be retried.

const BSKY_API = "https://public.api.bsky.app/xrpc";
const RETRY_DELAYS_MS = [1500, 4000];

// A handle is a domain name: https://atproto.com/specs/handle. The guards on
// either side leave alone email and fediverse addresses (@me@example.social)
// and package names (@scope.js/thing).
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HANDLE = new RegExp(
    `(?<![\\w@/.-])@((?:${LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)(?![\\w@/-])`,
    "gi",
);

// handle → DID, or null for something that looks like a handle but isn't one.
// A lookup that failed is left out, so the next rebuild tries it again.
const dids = new Map();

async function resolve(handle) {
    for (let attempt = 0; ; attempt++) {
        try {
            const res = await fetch(
                `${BSKY_API}/com.atproto.identity.resolveHandle?handle=${handle}`,
                { signal: AbortSignal.timeout(10000) },
            );
            // 400 is the API's answer for "nobody has that handle".
            if (res.status === 400) {
                dids.set(handle, null);
                return;
            }
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            dids.set(handle, (await res.json()).did);
            return;
        } catch (error) {
            if (attempt === RETRY_DELAYS_MS.length) {
                console.warn(`[mentions] Could not look up @${handle}, leaving it as text: ${error.message}`);
                return;
            }
            await new Promise((done) => setTimeout(done, RETRY_DELAYS_MS[attempt]));
        }
    }
}

// markdown-it is synchronous, so every handle is looked up before the build.
async function resolveAll(dir) {
    const files = (await readdir(dir, { recursive: true })).filter((file) => file.endsWith(".md"));
    const found = new Set();
    for (const text of await Promise.all(files.map((file) => readFile(join(dir, file), "utf8")))) {
        for (const [, handle] of text.matchAll(HANDLE)) found.add(handle.toLowerCase());
    }
    await Promise.all([...found].filter((handle) => !dids.has(handle)).map(resolve));
}

function linkMentions(state) {
    for (const block of state.tokens) {
        if (block.type !== "inline") continue;

        let linkDepth = 0;
        block.children = block.children.flatMap((token) => {
            if (token.type === "link_open" || (token.type === "html_inline" && /^<a[\s>]/i.test(token.content))) linkDepth++;
            if (token.type === "link_close" || (token.type === "html_inline" && /^<\/a\s*>/i.test(token.content))) linkDepth--;
            if (token.type !== "text" || linkDepth > 0) return [token];

            const text = (content) => Object.assign(new state.Token("text", "", 0), { content, level: token.level });
            const out = [];
            let end = 0;
            for (const match of token.content.matchAll(HANDLE)) {
                const did = dids.get(match[1].toLowerCase());
                if (!did) continue;
                const open = new state.Token("link_open", "a", 1);
                open.attrSet("href", `https://bsky.app/profile/${did}`);
                out.push(
                    text(token.content.slice(end, match.index)),
                    open,
                    text(match[0]),
                    new state.Token("link_close", "a", -1),
                );
                end = match.index + match[0].length;
            }
            return end ? [...out, text(token.content.slice(end))] : [token];
        });
    }
}

export default function(eleventyConfig) {
    eleventyConfig.on("eleventy.before", ({ directories }) => resolveAll(directories.input));
    eleventyConfig.amendLibrary("md", (md) => md.core.ruler.push("bluesky_mentions", linkMentions));
}
