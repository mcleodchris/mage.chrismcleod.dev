import slugify from "slugify";
import { validate as isUuid, v4 as uuidv4 } from "uuid";
import { stringify } from "yaml";
import { siteOrigin } from "./postArchive.mjs";
import { validDate } from "./validDate.mjs";

/**
 * Creates a content template based on the type and data provided.
 * @param {string} type - The type of content to create.
 * @param {object} data - The data to include in the content.
 * @returns {string} - The generated content.
 */
export function createContentTemplate(type, data) {
    const { frontmatter, content } = data;
    if (!frontmatter.id) frontmatter.id = uuidv4();

    // The blog's YAML 1.1 reader can turn date-like titles or tags into Dates.
    const options =
        type === "blog" || type === "bookmark"
            ? { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" }
            : {};
    const frontmatterString = stringify(frontmatter, options);
    return `---\n${frontmatterString}---\n\n${content}`;
}

// Match next.chrismcleod.dev/config/identity. A slash is a word separator,
// including in tags, and the URL follows the title regardless of the date.
export function slug(value) {
    return slugify(value.replace(/[/\\]+/g, "-"), {
        replacement: "-",
        remove: /[#,&,+()$~%.'":*?<>{}]/g,
        lower: true,
    });
}

export function slugTags(tags) {
    return [...new Set(tags.map((tag) => slug(tag.trim())).filter(Boolean))];
}

export function prepareBlogPost(data) {
    const { content, frontmatter = {} } = data;
    const { id, title, date = new Date().toISOString(), tags = [], description = "" } = frontmatter;
    if (
        typeof title !== "string" ||
        !title.trim() ||
        typeof content !== "string" ||
        !content.trim()
    ) {
        return { error: "A title and Markdown body are required" };
    }
    if (
        typeof description !== "string" ||
        !Array.isArray(tags) ||
        tags.some((tag) => typeof tag !== "string")
    ) {
        return { error: "Provide a text description and an array of tags" };
    }
    if (id !== undefined && !isUuid(id)) return { error: "Post ID must be a UUID" };
    if (!validDate(date)) return { error: "Enter a valid ISO publication date with a time zone" };

    const timestamp = new Date(date).toISOString();
    const name = slug(title.trim());
    const filename = `${timestamp.slice(0, 10)}-${name}.md`;
    if (
        !name ||
        /\p{Cc}/u.test(name) ||
        /^page-\d+$/.test(name) ||
        Buffer.byteLength(filename) > 255
    ) {
        return { error: "Choose a title that gives the post a valid, short URL" };
    }
    const fields = {
        id,
        date: timestamp,
        title: title.trim(),
        tags: slugTags(tags),
    };
    if (description.trim()) fields.description = description.trim();

    return {
        filename,
        url: new URL(`/blog/${name}/`, siteOrigin).href,
        markdown: createContentTemplate("blog", { frontmatter: fields, content }),
    };
}
