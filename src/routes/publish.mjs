import express from "express";
import { Octokit } from "octokit";
import log from "../utils/logger.mjs";
import { createPostArchive } from "../utils/postArchive.mjs";
import { createContentTemplate, prepareBlogPost } from "../utils/templates.mjs";

/**
 * @openapi
 * /posts:
 *   get:
 *     summary: List published blog posts for link search
 *     tags: [Publish]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: All published posts in archive order
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [posts]
 *               properties:
 *                 posts:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [title, url, date]
 *                     properties:
 *                       title: { type: string }
 *                       url: { type: string, format: uri }
 *                       date: { type: string, format: date-time }
 *       401:
 *         description: Missing or invalid Bearer token
 *       502:
 *         description: The blog archive is unavailable
 * /publish:
 *   post:
 *     summary: Create a blog or photo post in GitHub
 *     tags: [Publish]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [type, data]
 *             properties:
 *               type:
 *                 type: string
 *                 enum: [blog, photo]
 *               data:
 *                 type: object
 *                 required: [frontmatter, content]
 *                 properties:
 *                   frontmatter:
 *                     type: object
 *                     properties:
 *                       title: { type: string, description: Required for blog posts }
 *                       id: { type: string, format: uuid }
 *                       date: { type: string, format: date-time }
 *                       description: { type: string }
 *                       tags:
 *                         type: array
 *                         items: { type: string }
 *                   content: { type: string }
 *     responses:
 *       201:
 *         description: File created. Blog posts include the URL where the post will appear.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 url: { type: string, format: uri }
 *       400:
 *         description: Invalid post or draft
 *       401:
 *         description: Missing or invalid Bearer token
 *       409:
 *         description: Blog URL or file already exists
 *       413:
 *         description: Request exceeds 2 MiB
 *       502:
 *         description: GitHub request failed
 *       503:
 *         description: Missing publishing configuration
 */
export default function createPublishRouter(
    github = new Octokit({ auth: process.env.GITHUB_TOKEN }),
) {
    const router = express.Router();
    const archive = createPostArchive();

    router.get("/posts", async (_req, res) => {
        try {
            return res.json({ posts: await archive.list() });
        } catch {
            return res.status(502).json({ error: "The blog archive is unavailable" });
        }
    });

    router.post("/publish", express.json({ limit: "2mb" }), async (req, res) => {
        const { type, data } = req.body ?? {};
        const blog = type === "blog";
        if (
            (!blog && type !== "photo") ||
            !data?.frontmatter ||
            typeof data.frontmatter !== "object" ||
            Array.isArray(data.frontmatter)
        ) {
            return res
                .status(400)
                .json({ error: "Provide a blog or photo post with front matter" });
        }
        if (
            [req.body, data, data.frontmatter].some((part) => part.draft || part.status === "draft")
        ) {
            return res.status(400).json({ error: "Drafts cannot be published" });
        }

        const post = blog ? prepareBlogPost(data) : preparePhoto(data);
        if (post.error) return res.status(400).json({ error: post.error });
        // GITHUB_REPO is the separate photo site. Never fall back to it for blog posts.
        const repo = blog
            ? process.env.BLOG_REPO || process.env.MICROPUB_REPO
            : process.env.GITHUB_REPO;
        if (blog && !repo) {
            return res
                .status(503)
                .json({ error: "Set BLOG_REPO or MICROPUB_REPO on Mage before publishing" });
        }
        if (!repo || !process.env.GITHUB_OWNER || !process.env.GITHUB_TOKEN) {
            return res
                .status(503)
                .json({ error: "GitHub publishing is not configured for this site" });
        }
        // The filename includes the date, but the site URL depends only on the title.
        if (blog && !(await archive.reserve(post.url))) {
            return res
                .status(409)
                .json({ error: "This post URL is already in use. Choose a different title." });
        }

        const directory = contentDirectory(blog);
        const { GITHUB_NAME: name, GITHUB_EMAIL: email } = process.env;
        try {
            await github.request("PUT /repos/{owner}/{repo}/contents/{path}", {
                owner: process.env.GITHUB_OWNER,
                repo,
                path: `${directory}/${post.filename}`,
                ...(blog && { branch: process.env.BLOG_BRANCH || "develop" }),
                ...(name && email && { committer: { name, email } }),
                message: `Create new ${type} content`,
                content: Buffer.from(post.markdown).toString("base64"),
            });
        } catch (error) {
            if (blog) archive.release(post.url);
            // Octokit errors can include the request body and authentication details.
            log.error("GitHub post creation failed", { status: error.status });
            if (error.status === 409 || (error.status === 422 && /sha/i.test(error.message))) {
                return res
                    .status(409)
                    .json({ error: "Post conflict. Check whether it was already published." });
            }
            return res.status(502).json({ error: "GitHub could not create the post" });
        }
        if (blog) archive.committed(post.url);
        return res.status(201).json({ message: "Content created successfully", url: post.url });
    });

    return router;
}

function contentDirectory(blog) {
    const configured = blog
        ? process.env.BLOG_CONTENT_PATH?.trim()
        : process.env.PHOTO_CONTENT_PATH;
    const directory = (configured || "src/posts").replace(/\/+$/, "");
    // Older stacks can still specify Mage's former default. Eleventy reads posts from src/posts.
    return blog && directory === "src/blog" ? "src/posts" : directory;
}

function preparePhoto(data) {
    const markdown = createContentTemplate("photo", data);
    if (typeof data.frontmatter.id !== "string" || !/^[\w-]+$/.test(data.frontmatter.id))
        return { error: "Invalid photo ID" };
    return { markdown, filename: `${data.frontmatter.id}.md` };
}
