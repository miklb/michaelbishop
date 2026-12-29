import { watchedName } from "../../_config/watched.js";

export default {
    layout: "layouts/article.njk",
    tags: "watch",
    permalink: "/watched/{{ page.fileSlug }}/",
    eleventyComputed: {
        title: (data) => `Watched ${watchedName(data.watched)}`,
    },
};
