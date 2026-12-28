import express from "express";
import multer from "multer";
import { Octokit } from "octokit";
import { micropubAuth } from "../middleware/micropubAuth.mjs";
import { fetchBookmarkTitle } from "../utils/bookmarkTitle.mjs";
import log from "../utils/logger.mjs";
import { getLastUploadedImage, handleUpload } from "../utils/micropubHandlers.mjs";
import { generateMicropubMarkdown } from "../utils/micropubMarkdown.mjs";
import {
    createPostArchive,
    fetchBookmarkPermalinks,
    micropubBaseUrl,
} from "../utils/postArchive.mjs";

function datedPath(postType, published) {
    const date = new Date(published);
    const pad = (n) => n.toString().padStart(2, "0");
    const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
    return `${postType}s/${day}${pad(date.getHours())}${pad(date.getMinutes())}/`;
}

function invalidRequest(res, description) {
    return res.status(400).json({ error: "invalid_request", error_description: description });
}

/**
 * @openapi
 * /micropub/media:
 *   get:
 *     summary: Get the most recent image upload
 *     tags: [Micropub]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema: { type: string, enum: [last] }
 *     responses:
 *       200:
 *         description: Latest image
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Image' }
 *       400:
 *         description: Invalid query
 *       404:
 *         description: No uploads
 * /micropub/bookmark-title:
 *   post:
 *     summary: Suggest an editable title for a public web page
 *     tags: [Micropub]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [url]
 *             properties:
 *               url: { type: string, format: uri }
 *     responses:
 *       200:
 *         description: Page title or an empty string when no title was found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [title]
 *               properties:
 *                 title: { type: string }
 *       400:
 *         description: Invalid or unsupported URL
 *       401:
 *         description: Missing or invalid Bearer token
 *       502:
 *         description: Unable to read the page
 * /micropub:
 *   post:
 *     summary: Create a note, bookmark or like
 *     tags: [Micropub]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [type, properties]
 *             properties:
 *               type: { type: array, items: { type: string }, example: [h-entry] }
 *               properties:
 *                 type: object
 *                 properties:
 *                   bookmark-of: { type: array, items: { type: string, format: uri } }
 *                   name: { type: array, items: { type: string }, description: Required for bookmarks }
 *                   content: { type: array, items: { type: string } }
 *                   category: { type: array, items: { type: string } }
 *                   published: { type: array, items: { type: string, format: date-time } }
 *                   like-of: { type: array, items: { type: string, format: uri } }
 *     responses:
 *       202:
 *         description: File committed. Location and the JSON url identify the site page.
 *         headers:
 *           Location:
 *             schema: { type: string, format: uri }
 *       400:
 *         description: Invalid entry
 *       401:
 *         description: Missing or invalid Bearer token
 *       409:
 *         description: Bookmark URL or file already exists
 *       502:
 *         description: GitHub request failed
 */
export default function createMicropubRouter(
    github = new Octokit({ auth: process.env.GITHUB_TOKEN }),
) {
    const router = express.Router();
    const bookmarks = createPostArchive(fetchBookmarkPermalinks);
    const upload = multer({
        dest: process.env.TEMP_PATH || "temp/",
        limits: { fileSize: 150 * 1024 * 1024 },
    });

    router.use((req, _res, next) => {
        req.container = req.database?.container?.(process.env.COSMOS_CONTAINER || "images");
        next();
    });

    router.post("/media", upload.single("file"), handleUpload);
    router.get("/media", getLastUploadedImage);

    router.post("/bookmark-title", micropubAuth, express.json(), async (req, res) => {
        res.set("Cache-Control", "no-store");
        try {
            const title = await fetchBookmarkTitle(req.body?.url);
            if (title === null) return invalidRequest(res, "Enter a public HTTP or HTTPS URL");
            return res.json({ title });
        } catch {
            // The destination URL can contain private query parameters.
            return res.status(502).json({
                error: "server_error",
                error_description: "Could not read the page title. Enter one manually.",
            });
        }
    });

    router.get("/", (req, res) => {
        if (req.query.q === "config") {
            return res.json({
                "media-endpoint": `${process.env.SITE_BASE_URL || "http://localhost:3000"}/micropub/media`,
                "syndicate-to": [],
            });
        }
        return invalidRequest(res, "Unknown query");
    });

    router.post(
        "/",
        micropubAuth,
        express.json(),
        express.urlencoded({ extended: true }),
        async (req, res) => {
            const payload = req.body;
            const properties = payload?.properties;
            if (
                !payload?.type ||
                !properties ||
                typeof properties !== "object" ||
                Array.isArray(properties)
            ) {
                return invalidRequest(res, "Missing required Micropub fields");
            }
            for (const key of Object.keys(properties)) {
                if (!Array.isArray(properties[key])) properties[key] = [properties[key]];
            }

            const bookmark = Object.hasOwn(properties, "bookmark-of");
            const postType = bookmark ? "bookmark" : properties["like-of"] ? "like" : "note";
            if (postType === "note" && !properties.content) {
                return invalidRequest(res, "Missing 'content' for note");
            }
            const requestedDate = properties.published?.[0];
            const published = bookmark ? requestedDate : requestedDate || new Date().toISOString();
            const post = generateMicropubMarkdown(payload, postType, {
                date: published,
                title: properties.name?.[0],
            });
            if (post.error) return invalidRequest(res, post.error);

            const owner = process.env.GITHUB_OWNER;
            const repo = bookmark
                ? process.env.BLOG_REPO || process.env.MICROPUB_REPO
                : process.env.MICROPUB_REPO;
            if (!owner || !repo || !process.env.GITHUB_TOKEN) {
                return res.status(500).json({
                    error: "server_error",
                    error_description: "GitHub configuration missing",
                });
            }

            const path = bookmark ? `bookmarks/${post.slug}/` : datedPath(postType, published);
            const url = new URL(path, micropubBaseUrl());
            if (bookmark && !(await bookmarks.reserve(url.pathname))) {
                return res.status(409).json({
                    error: "invalid_request",
                    error_description:
                        "This bookmark URL is already in use. Choose a different title.",
                });
            }

            try {
                // Omitting a SHA tells GitHub to create a new file only.
                await github.rest.repos.createOrUpdateFileContents({
                    owner,
                    repo,
                    path: post.filePath,
                    message: `Micropub ${postType} post ${post.slug}`,
                    content: Buffer.from(post.markdown).toString("base64"),
                    branch: (bookmark && process.env.BLOG_BRANCH) || "develop",
                });
            } catch (err) {
                if (bookmark) bookmarks.release(url.pathname);
                log.error("Micropub GitHub commit failed", { status: err.status });
                if (
                    bookmark &&
                    (err.status === 409 || (err.status === 422 && /sha/i.test(err.message)))
                ) {
                    return res.status(409).json({
                        error: "invalid_request",
                        error_description:
                            "Bookmark conflict. Check whether it was already published.",
                    });
                }
                return res.status(502).json({
                    error: "server_error",
                    error_description: "GitHub commit failed",
                });
            }
            if (bookmark) bookmarks.committed(url.pathname);
            return res.status(202).location(url.href).json({ url: url.href });
        },
    );

    router.use((err, _req, res, _next) => {
        if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
            return invalidRequest(res, "File too large");
        }
        if (err.type === "entity.parse.failed") return invalidRequest(res, "Malformed JSON");
        log.error("Micropub route error", { status: err.status });
        res.status(500).json({
            error: "server_error",
            error_description: "Internal server error",
        });
    });

    return router;
}
