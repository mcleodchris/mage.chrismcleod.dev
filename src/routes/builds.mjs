import { Octokit } from "@octokit/rest";
import express from "express";
import log from "../utils/logger.mjs";

const cacheMs = 10_000;
// Two calls per refresh must share GitHub's 60 anonymous requests/hour per IP.
const publicCacheMs = 150_000;

async function siteBuilds(listRuns, repo, branch) {
    const owner = process.env.GITHUB_OWNER;
    if (!repo || !owner) return null;

    try {
        const { data } = await listRuns({
            owner,
            repo,
            workflow_id: "deploy-to-bunny.yml",
            branch,
            per_page: 10,
            request: { signal: AbortSignal.timeout(6_000) },
        });
        // A queued push can be newer than the running build. Reruns also keep
        // their original run number, so compare update times for the last result.
        const runs = data.workflow_runs.sort(
            (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
        );
        const current =
            runs.find((run) => run.status === "in_progress") ??
            runs.find((run) => run.status !== "completed");
        const latest = runs.find((run) => run.status === "completed");

        function summary(run) {
            if (!run) return null;
            return {
                number: run.run_number,
                status: run.status === "completed" ? run.conclusion : run.status,
                url: `https://github.com/${owner}/${repo}/actions/runs/${run.id}`,
                updatedAt: run.updated_at,
            };
        }
        return { current: summary(current), latest: summary(latest) };
    } catch (error) {
        log.warn("Could not read GitHub Actions builds", { repo, status: error.status });
        return null;
    }
}

/**
 * @openapi
 * /builds:
 *   get:
 *     summary: Get active and last completed deployment runs for the blog and photos
 *     tags: [Publish]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: A null site is unavailable. A null run means no matching recent build.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [blog, photos]
 *               properties:
 *                 blog: { $ref: '#/components/schemas/SiteBuilds' }
 *                 photos: { $ref: '#/components/schemas/SiteBuilds' }
 *                 refreshAfterSeconds:
 *                   type: integer
 *                   description: Time until Mage can check GitHub again
 *       401:
 *         description: Missing or invalid Bearer token
 * components:
 *   schemas:
 *     SiteBuilds:
 *       type: object
 *       nullable: true
 *       required: [current, latest]
 *       properties:
 *         current: { $ref: '#/components/schemas/BuildRun' }
 *         latest: { $ref: '#/components/schemas/BuildRun' }
 *     BuildRun:
 *       type: object
 *       nullable: true
 *       required: [number, status, url, updatedAt]
 *       properties:
 *         number: { type: integer }
 *         status: { type: string, description: GitHub run status or completed conclusion }
 *         url: { type: string, format: uri }
 *         updatedAt: { type: string, format: date-time }
 */
export default function createBuildsRouter(
    github = new Octokit({ auth: process.env.GITHUB_TOKEN || undefined }),
    publicGithub = new Octokit(),
) {
    const router = express.Router();
    let useToken = Boolean(process.env.GITHUB_TOKEN);
    let pending;
    let expires = 0;

    async function listRuns(options) {
        const authenticated = useToken;
        const client = authenticated ? github : publicGithub;
        try {
            return await client.rest.actions.listWorkflowRuns(options);
        } catch (error) {
            // Only invalid credentials trigger public reads, never rate limits.
            if (authenticated && error.status === 401) {
                if (useToken)
                    log.warn("GitHub rejected GITHUB_TOKEN. Checking public builds only.");
                useToken = false;
                expires = Date.now() + publicCacheMs;
                return listRuns(options);
            }
            if (error.status === 403 || error.status === 429) {
                const headers = error.response?.headers;
                const reset =
                    headers?.["x-ratelimit-remaining"] === "0"
                        ? Number(headers["x-ratelimit-reset"]) * 1000
                        : 0;
                const retry = Number(headers?.["retry-after"]) || 60;
                expires = Math.max(expires, reset || 0, Date.now() + retry * 1000);
            }
            throw error;
        }
    }

    router.get("/builds", async (_req, res) => {
        if (!pending || Date.now() >= expires) {
            expires = Date.now() + (useToken ? cacheMs : publicCacheMs);
            const { BLOG_REPO, MICROPUB_REPO, BLOG_BRANCH, GITHUB_REPO } = process.env;
            pending = Promise.all([
                siteBuilds(listRuns, BLOG_REPO || MICROPUB_REPO, BLOG_BRANCH || "develop"),
                siteBuilds(listRuns, GITHUB_REPO, "main"),
            ]);
        }
        const [blog, photos] = await pending;
        const refreshAfterSeconds = Math.max(0, Math.ceil((expires - Date.now()) / 1000));
        res.set("Cache-Control", "no-store").json({ blog, photos, refreshAfterSeconds });
    });
    return router;
}
