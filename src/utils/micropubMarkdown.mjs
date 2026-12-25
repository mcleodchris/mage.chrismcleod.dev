import path from "node:path";
import { v4 as uuidv4 } from "uuid";
import { parseBookmarkUrl } from "./bookmarkUrl.mjs";
import log from "./logger.mjs";
import { createContentTemplate, slug, slugTags } from "./templates.mjs";
import { validDate } from "./validDate.mjs";

function prepareBookmark(properties, options) {
    const single = ["bookmark-of", "name", "published", "content"];
    if (single.some((key) => properties[key] && properties[key].length !== 1)) {
        return { error: "Provide one value per bookmark field, except for tags" };
    }
    const target = properties["bookmark-of"]?.[0];
    if (!parseBookmarkUrl(target)) {
        return { error: "Enter a valid HTTP or HTTPS bookmark URL without credentials" };
    }
    const bookmarkOf = target.trim();

    const { title = properties.name?.[0], date = properties.published?.[0] } = options;
    const name = typeof title === "string" ? title.trim() : "";
    const tags = properties.category ?? [];
    const content = properties.content ? properties.content[0] : "";
    if (typeof content !== "string" || tags.some((tag) => typeof tag !== "string")) {
        return { error: "Provide a text comment and text tags" };
    }
    if (date !== undefined && !validDate(date)) {
        return { error: "Enter a valid ISO publication date with a time zone" };
    }
    const timestamp = (date ? new Date(date) : new Date()).toISOString();
    const identity = slug(name);
    const filename = `${timestamp.slice(0, 10)}-${identity}.md`;
    // The site uses /bookmarks/0/ for the listing and redirects /bookmarks/1/ to it.
    if (
        !identity ||
        /^[01]$/.test(identity) ||
        /\p{Cc}/u.test(identity) ||
        Buffer.byteLength(filename) > 255
    ) {
        return { error: "Choose a title that gives the bookmark a valid, short URL" };
    }

    // Keep the exact saved address, including its query and fragment, for citation matching.
    const frontmatter = { id: uuidv4(), date: timestamp, title: name, bookmarkOf };
    const topics = slugTags(tags);
    // These would create system tag pages forbidden by the site's helpers/check-build.js.
    const reserved = topics.find((tag) => ["graph", "subscriptions", "redirects"].includes(tag));
    if (reserved) return { error: `The site reserves the tag “${reserved}”. Choose another tag.` };
    if (topics.some((tag) => Buffer.byteLength(tag) > 255 || /\p{Cc}/u.test(tag))) {
        return { error: "Choose shorter tags without control characters" };
    }
    if (topics.length) frontmatter.tags = topics;
    return {
        markdown: createContentTemplate("bookmark", { frontmatter, content }),
        filePath: `src/bookmarks/${filename}`,
        slug: identity,
    };
}

// Helper to generate random 5-character string
function randomString(length = 5) {
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
    let result = "";
    for (let i = 0; i < length; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
}

function toYaml(obj, indent = 0) {
    const pad = "  ".repeat(indent);
    return Object.entries(obj)
        .filter(([_, value]) => value !== undefined)
        .map(([key, value]) => {
            if (Array.isArray(value)) {
                if (value.length === 0) return `${pad}${key}: []`;
                return `${pad}${key}:\n${value
                    .map((v) => {
                        if (typeof v === "object" && v !== null) {
                            return `${pad}  -\n${toYaml(v, indent + 2)}`;
                        } else {
                            return `${pad}  - ${JSON.stringify(v)}`;
                        }
                    })
                    .join("\n")}`;
            } else if (typeof value === "object" && value !== null) {
                return `${pad}${key}:\n${toYaml(value, indent + 1)}`;
            } else {
                return `${pad}${key}: ${JSON.stringify(value)}`;
            }
        })
        .join("\n");
}

/**
 * Utility to generate 11ty-compatible markdown with YAML frontmatter for Micropub posts.
 * @param {Object} micropub - Original Micropub JSON payload
 * @param {string} postType - note|bookmark|like
 * @param {Object} options - { date, title, _url, extraFrontmatter }
 * @returns {Object} { markdown, filePath, slug } or { error } on invalid bookmark input
 */
export function generateMicropubMarkdown(micropub, postType, options = {}) {
    if (postType === "bookmark") return prepareBookmark(micropub.properties, options);
    const { date, title, _url, extraFrontmatter = {} } = options;
    const published = date || new Date().toISOString();
    const slug = randomString(5);
    let fileDir = "notes";
    const frontmatter = {
        id: uuidv4(),
        title,
        date: published,
        type: postType,
        micropub,
        ...extraFrontmatter,
    };
    let content = "";
    log.debug(`[MicropubMarkdown] Generating markdown for postType: ${postType}, slug: ${slug}`);
    log.debug(`[MicropubMarkdown] Payload: ${JSON.stringify(micropub)}`);
    if (postType === "note") {
        fileDir = "notes";
        content = micropub.properties.content?.[0] || "";
        frontmatter.tags = micropub.properties.category || [];
        log.debug(`[MicropubMarkdown] Note content: ${content}`);
    } else if (postType === "like") {
        fileDir = "likes";
        frontmatter.likeOf = micropub.properties["like-of"]?.[0] || "";
        frontmatter.tags = micropub.properties.category || [];
        content = micropub.properties.content?.[0] || "";
        log.debug(`[MicropubMarkdown] Like content: ${content}, likeOf: ${frontmatter.likeOf}`);
    }
    // YAML frontmatter
    // Helper to convert JS object to nested YAML

    const yaml = `---\n${toYaml(frontmatter)}\n---\n\n`;
    log.debug(`[MicropubMarkdown] YAML frontmatter: ${yaml}`);
    const markdown = `${yaml + content}\n`;
    // File path: src/{type}/YYYY-MM-DD-{slug}.md
    const dateObj = new Date(published);
    const yyyy = dateObj.getUTCFullYear();
    const mm = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(dateObj.getUTCDate());
    const fileName = `${yyyy}-${mm}-${dd}-${slug}.md`;
    const filePath = path.join("src", fileDir, fileName);
    log.debug(`[MicropubMarkdown] Markdown file path: ${filePath}`);
    return { markdown, filePath, slug };
}
