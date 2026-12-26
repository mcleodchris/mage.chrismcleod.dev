import { DomUtils, parseDocument } from "htmlparser2";
import { validDate } from "./validDate.mjs";

export const siteOrigin = "https://chrismcleod.dev";

export function micropubBaseUrl() {
    const base = new URL(process.env.SITE_BASE_URL || siteOrigin);
    // Resolve relative URLs under the configured directory, even for a base like /site.
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    return base;
}

const hasClass = (name) => (node) => node.attribs.class?.split(/\s+/).includes(name);

// The previous design has no JSON archive. The JSON feed only covers the latest
// 24 posts, but the paginated h-entry lists go all the way back to 2002.
async function readArchivePages(options) {
    const posts = [];
    for (let page = 0; page < 100; page++) {
        const response = await fetch(`${siteOrigin}/blog/page-${page}/`, options);
        if (!response.ok) throw new Error("Could not read blog page");
        const document = parseDocument(await response.text());
        for (const entry of DomUtils.findAll(hasClass("h-entry"), document)) {
            const name = DomUtils.findOne(hasClass("p-name"), entry);
            const link = DomUtils.findOne(hasClass("u-url"), entry);
            const date = DomUtils.findOne(hasClass("dt-published"), entry);
            if (name && link && date) {
                posts.push({
                    title: DomUtils.textContent(name),
                    url: link.attribs.href,
                    date: date.attribs.datetime,
                });
            }
        }
        // Only fetch numbered pages on our own origin, never an arbitrary next URL.
        if (!DomUtils.existsOne((node) => node.attribs.rel === "next", document)) return posts;
    }
    throw new Error("Too many archive pages");
}

async function fetchPosts() {
    const options = { signal: AbortSignal.timeout(10_000), redirect: "error" };
    const response = await fetch(`${siteOrigin}/archive/posts.json`, options);
    let posts;
    if (response.status === 404) {
        await response.body?.cancel();
        posts = await readArchivePages(options);
    } else {
        if (!response.ok) throw new Error("Could not read post archive");
        posts = (await response.json()).posts;
    }

    const links = [];
    for (const item of posts) {
        const { title, date, url } = item ?? {};
        if (typeof title !== "string" || !title.trim() || !validDate(date)) continue;
        if (typeof url !== "string" || !URL.canParse(url, siteOrigin)) continue;
        const link = new URL(url, siteOrigin);
        if (
            link.origin === siteOrigin &&
            !link.username &&
            !link.password &&
            !link.search &&
            !link.hash &&
            /^\/blog\/[^/]+\/$/.test(link.pathname)
        ) {
            links.push({ title: title.trim(), date, url: link.href });
        }
    }
    if (!links.length) throw new Error("No valid archive posts");
    return links;
}

// The bookmark index calls the external address "url" and the site's own URL "permalink".
export async function fetchBookmarkPermalinks() {
    const base = micropubBaseUrl();
    const response = await fetch(new URL("bookmarks/data.json", base).href, {
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
    });
    if (!response.ok) throw new Error("Could not read bookmark index");
    const { bookmarks } = await response.json();
    const links = [];
    for (const item of bookmarks) {
        const url = item?.permalink;
        if (typeof url !== "string" || !URL.canParse(url, base)) continue;
        const link = new URL(url, base);
        if (link.origin !== base.origin || !link.pathname.startsWith(base.pathname)) continue;
        if (/^bookmarks\/[^/]+\/$/.test(link.pathname.slice(base.pathname.length))) {
            links.push({ url: link.pathname });
        }
    }
    if (!links.length) throw new Error("No valid bookmark permalinks");
    return links;
}

/** Keep confirmed public links separate from writes waiting for a site build. */
export function createPostArchive(load = fetchPosts) {
    let pending;
    let expires;
    let published = new Set();
    const reservations = new Map();

    function index(posts) {
        published = new Set();
        for (const { url } of posts) {
            published.add(url);
            if (reservations.get(url) === "committed") reservations.delete(url);
        }
        return posts;
    }

    function list() {
        if (!pending || Date.now() >= expires) {
            expires = Date.now() + 5 * 60_000;
            pending = load()
                .then(index)
                .catch((error) => {
                    pending = undefined;
                    throw error;
                });
        }
        return pending;
    }

    return {
        list,
        async reserve(url) {
            // During an outage, check the last successful index and allow new URLs.
            await list().catch(() => null);
            // Keep the check and reservation synchronous across concurrent requests.
            if (published.has(url) || reservations.has(url)) return false;
            reservations.set(url, "pending");
            return true;
        },
        committed(url) {
            reservations.set(url, "committed");
        },
        release(url) {
            reservations.delete(url);
        },
    };
}
