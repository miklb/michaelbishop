/**
 * Client-side webmention fetcher
 * Supplements build-time webmentions with fresh data from webmention.io
 *
 * Everything in a mention is written by whoever sent it, and webmention.io
 * passes names, photo URLs and plain text through unescaped. Set them as text
 * or DOM properties; never build an HTML string out of them.
 */

class WebmentionFetcher {
    constructor(options = {}) {
        this.domain = options.domain || 'michaelbishop.me';
        this.container = document.querySelector('.webmentions');
        this.debug = options.debug || false;
        
        // Use canonical URL for matching, not localhost
        const path = window.location.pathname.replace(/\/$/, '') + '/';
        this.target = `https://${this.domain}${path}`;
        this.existingIds = new Set();
        
        // Collect IDs of webmentions already rendered at build time
        // Check both id="webmention-{id}" (replies) and data-wm-id (facepile items)
        this.container?.querySelectorAll('[id^="webmention-"]').forEach(el => {
            const id = el.id.replace('webmention-', '');
            this.existingIds.add(id);
        });
        this.container?.querySelectorAll('[data-wm-id]').forEach(el => {
            this.existingIds.add(el.dataset.wmId);
        });

        if (this.debug) {
            console.log('[Webmentions] Debug Mode');
            console.log('[Webmentions] Target URL:', this.target);
            console.log('[Webmentions] Container found:', !!this.container);
            console.log('[Webmentions] Existing IDs:', Array.from(this.existingIds));
        }
    }

    async fetch() {
        if (!this.container) {
            if (this.debug) console.log('[Webmentions] No container found, exiting');
            return;
        }

        try {
            // Try both with and without .html extension
            const targets = [
                this.target,
                this.target.replace(/\.html$/, ''),
                this.target.endsWith('.html') ? this.target : this.target + '.html'
            ];
            const uniqueTargets = [...new Set(targets)];
            
            if (this.debug) {
                console.log('[Webmentions] Checking targets:', uniqueTargets);
            }

            const allMentions = [];
            
            // Fetch webmentions for all possible URL variations
            for (const target of uniqueTargets) {
                const url = `https://webmention.io/api/mentions.jf2?target=${encodeURIComponent(target)}&per-page=100`;
                if (this.debug) console.log('[Webmentions] Fetching from:', url);
                
                const response = await fetch(url);
                
                if (!response.ok) {
                    if (this.debug) console.log('[Webmentions] Response not OK:', response.status, response.statusText);
                    continue;
                }
                
                const data = await response.json();
                const mentions = data.children || [];
                allMentions.push(...mentions);
                
                if (this.debug) {
                    console.log(`[Webmentions] Mentions for ${target}:`, mentions.length);
                }
            }
            
            // Deduplicate by wm-id
            const uniqueMentions = Array.from(
                new Map(allMentions.map(m => [m['wm-id'], m])).values()
            );
            
            if (this.debug) {
                console.log('[Webmentions] Total unique mentions received:', uniqueMentions.length);
                console.log('[Webmentions] Mention types:', uniqueMentions.map(m => m['wm-property']));
            }
            
            // Filter to only new mentions not rendered at build time
            const newMentions = uniqueMentions.filter(m => !this.existingIds.has(String(m['wm-id'])));
            
            if (this.debug) {
                console.log('[Webmentions] New mentions to render:', newMentions.length);
                if (newMentions.length > 0) {
                    console.log('[Webmentions] New mention details:', newMentions);
                }
            }
            
            if (newMentions.length > 0) {
                this.render(newMentions);
            } else if (this.debug) {
                console.log('[Webmentions] No new mentions to render');
            }
        } catch (error) {
            console.error('[Webmentions] Fetch failed:', error);
        }
    }

    render(mentions) {
        const likes = mentions.filter(m => m['wm-property'] === 'like-of');
        const reposts = mentions.filter(m => m['wm-property'] === 'repost-of');
        const replies = mentions.filter(m => m['wm-property'] === 'in-reply-to');
        const other = mentions.filter(m => m['wm-property'] === 'mention-of');

        if (likes.length) this.renderFacepile('Likes', likes, '.webmentions__facepile:has(h3:contains("Like"))');
        if (reposts.length) this.renderFacepile('Reposts', reposts, '.webmentions__facepile:has(h3:contains("Repost"))');
        if (replies.length) this.renderReplies(replies);
        if (other.length) this.renderReplies(other);
    }

    renderFacepile(type, mentions, existingSelector) {
        // Find or create facepile container
        let facepile = this.container.querySelector(`.webmentions__facepile--${type.toLowerCase()}`);
        
        if (!facepile) {
            // Look for existing facepile by heading text
            const headings = this.container.querySelectorAll('.webmentions__facepile h3');
            for (const h of headings) {
                if (h.textContent.includes(type.replace(/s$/, ''))) {
                    facepile = h.parentElement;
                    break;
                }
            }
        }

        if (!facepile) {
            // Create new facepile section
            facepile = document.createElement('div');
            facepile.className = `webmentions__facepile webmentions__facepile--${type.toLowerCase()}`;
            facepile.innerHTML = `<h3>${mentions.length} ${type}</h3>`;
            // Insert after h2
            const h2 = this.container.querySelector('h2');
            h2.after(facepile);
        } else {
            // Update count in heading
            const h3 = facepile.querySelector('h3');
            const currentCount = parseInt(h3.textContent) || 0;
            const singular = type.replace(/s$/, '');
            const newCount = currentCount + mentions.length;
            h3.textContent = `${newCount} ${newCount === 1 ? singular : type}`;
        }

        // Add new faces
        mentions.forEach(mention => {
            const url = this.safeUrl(mention.url);
            const img = this.createAvatar(mention.author?.photo, mention.author?.name || 'Anonymous');
            let face = img;

            if (url) {
                face = this.createLink(url, 'h-card u-url link-u-exempt');
                face.append(img);
            }

            face.dataset.wmId = mention['wm-id'];
            facepile.append(face);
        });
    }

    renderReplies(mentions) {
        const heading = mentions[0]['wm-property'] === 'in-reply-to' ? 'Replies' : 'Mentions';
        let last = Array.from(this.container.querySelectorAll('h3')).find(h => h.textContent.trim() === heading);

        if (!last) {
            last = document.createElement('h3');
            last.textContent = heading;
            this.container.append(last);
        }

        // Add after the mentions already under this heading, not under the next one
        while (last.nextElementSibling?.matches('article.webmention')) {
            last = last.nextElementSibling;
        }

        mentions.forEach(mention => {
            const article = this.createReply(mention);
            last.after(article);
            last = article;
        });
    }

    createReply(mention) {
        const { icon, label } = this.getSourceLabel(mention);
        const authorName = mention.author?.name;

        const article = document.createElement('article');
        article.className = 'webmention webmention--fresh';
        article.id = `webmention-${mention['wm-id']}`;

        const meta = document.createElement('div');
        meta.className = 'webmention__meta';
        meta.append(this.createAvatar(mention.author?.photo, authorName || label));

        const name = document.createElement('strong');
        name.className = 'p-name';
        if (!authorName && icon) {
            const i = document.createElement('i');
            i.className = `fa-brands ${icon}`;
            name.append(i, ' ');
        }
        name.append(authorName || label);

        const link = this.createLink(this.safeUrl(mention.url), 'h-card u-url');
        link.append(name);
        const span = document.createElement('span');
        span.append(link);
        meta.append(span);

        if (mention.published) {
            const time = document.createElement('time');
            time.className = 'postlist-date';
            time.dateTime = mention.published;
            time.textContent = new Date(mention.published).toLocaleDateString('en-US', {
                weekday: 'short', month: 'short', day: 'numeric', year: 'numeric'
            });
            meta.append(time);
        }

        const content = document.createElement('div');
        content.className = 'webmention__content';
        this.setContent(content, mention.content);

        article.append(meta, content);
        return article;
    }

    createAvatar(photo, alt) {
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.width = 48;
        img.height = 48;
        img.alt = alt;
        img.src = this.safeUrl(photo) || '/assets/img/webmention.svg';
        return img;
    }

    createLink(url, className) {
        const link = document.createElement('a');
        link.className = className;
        if (url) link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        return link;
    }

    setContent(element, content) {
        // setHTML() is the browser's own sanitizer. Without it, show plain text;
        // the formatted version arrives with the next build.
        if (content?.html && element.setHTML) {
            element.setHTML(content.html);
        } else {
            element.textContent = content?.text || '';
        }
    }

    safeUrl(value) {
        try {
            const url = new URL(value);
            return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
        } catch {
            return '';
        }
    }

    getSourceLabel(mention) {
        const url = mention.url || '';
        const source = mention['wm-source'] || '';
        
        if (url.includes('bsky.app') || source.includes('bsky.brid.gy')) {
            return { icon: 'fa-bluesky', label: 'via Bluesky' };
        } else if (url.includes('mastodon') || source.includes('fed.brid.gy')) {
            return { icon: 'fa-mastodon', label: 'via Mastodon' };
        }
        return { icon: null, label: 'Anonymous' };
    }
}

// Initialize on DOMContentLoaded
document.addEventListener('DOMContentLoaded', () => {
    // Enable debug mode by adding ?debug-webmentions to the URL
    const debug = window.location.search.includes('debug-webmentions');
    const fetcher = new WebmentionFetcher({ debug });
    fetcher.fetch();
});
