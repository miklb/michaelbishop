import { findPoster, findPreview } from "../../_config/posters.js";
import { watchedName } from "../../_config/watched.js";

export default {
    layout: "layouts/article.njk",
    tags: "watch",
    permalink: "/watched/{{ page.fileSlug }}/",
    eleventyComputed: {
        title: (data) => `Watched ${watchedName(data.watched)}`,
        poster: (data) => findPoster(data.watched),
        preview: (data) => findPreview(data.watched), // used by meta, in content.11tydata.js
    },
};
