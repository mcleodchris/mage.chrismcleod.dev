import express from "express";
import log from "../utils/logger.mjs";
import {
    listNoteSyndications,
    processBlogFeed,
    processNoteFeed,
    SiteFeedError,
} from "../utils/siteFeedHandler.mjs";

const router = express.Router();

function siteContainer(req) {
    return req.database.container(
        process.env.NOTES_CROSSPOST_CONTAINER || process.env.CROSSPOST_CONTAINER || "crosspost",
    );
}

/**
 * @openapi
 * components:
 *   securitySchemes:
 *     bearerAuth:
 *       type: http
 *       scheme: bearer
 *       description: Mage SHARED_SECRET
 *   schemas:
 *     SiteFeedResult:
 *       type: object
 *       required: [mode, initialized, baselineCount, actions]
 *       properties:
 *         mode:
 *           type: string
 *           enum: [initialize, dry-run, publish]
 *         initialized:
 *           type: boolean
 *         initializedAt:
 *           type: string
 *           format: date-time
 *         baselineCount:
 *           type: integer
 *         actions:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               url:
 *                 type: string
 *                 format: uri
 *               destination:
 *                 type: string
 *                 enum: [mastodon, bluesky]
 *               outcome:
 *                 type: string
 *                 enum: [would-send, would-retry, sent, already-published, failed, deferred, busy]
 *               status:
 *                 type: integer
 *                 description: Bridgy HTTP status, if available
 *               error:
 *                 type: string
 *                 enum: [network, timeout]
 *               retryAt:
 *                 type: integer
 *                 format: int64
 *                 description: Earliest next attempt in Unix milliseconds
 *   requestBodies:
 *     SiteFeedMode:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             required: [mode]
 *             properties:
 *               mode:
 *                 type: string
 *                 enum: [dry-run, initialize, publish]
 *   responses:
 *     SiteFeedSuccess:
 *       description: Baseline, preview or completed delivery
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/SiteFeedResult'
 *     SiteFeedInvalidMode:
 *       description: Invalid or missing mode
 *     SiteFeedUnauthorized:
 *       description: Missing or invalid Bearer token
 *     SiteFeedConflict:
 *       description: Missing baseline on publish or concurrent initialization
 *     SiteFeedStorageError:
 *       description: Storage or configuration error
 *     SiteFeedInvalidFeed:
 *       description: Unavailable or invalid feed
 *     SiteFeedPending:
 *       description: Pending deliveries, rate limit or temporary failure. Retry after the indicated delay.
 *       headers:
 *         Retry-After:
 *           schema:
 *             type: integer
 *       content:
 *         application/json:
 *           schema:
 *             oneOf:
 *               - $ref: '#/components/schemas/SiteFeedResult'
 *               - type: object
 *                 required: [error]
 *                 properties:
 *                   error:
 *                     type: string
 * /notes/webhook:
 *   post:
 *     summary: Process the chrismcleod.dev notes feed for Bridgy
 *     description: Initialize once without sending. Dry-run previews without writing or sending. Publish sends new notes and eligible retries only. Successful deliveries remain sent even if Bridgy supplies no usable permalink.
 *     tags: [Notes]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       $ref: '#/components/requestBodies/SiteFeedMode'
 *     responses:
 *       200:
 *         $ref: '#/components/responses/SiteFeedSuccess'
 *       400:
 *         $ref: '#/components/responses/SiteFeedInvalidMode'
 *       401:
 *         $ref: '#/components/responses/SiteFeedUnauthorized'
 *       409:
 *         $ref: '#/components/responses/SiteFeedConflict'
 *       500:
 *         $ref: '#/components/responses/SiteFeedStorageError'
 *       502:
 *         $ref: '#/components/responses/SiteFeedInvalidFeed'
 *       503:
 *         $ref: '#/components/responses/SiteFeedPending'
 * /blog/webhook:
 *   post:
 *     summary: Cross-post chrismcleod.dev blog posts to Mastodon via Bridgy
 *     description: Initialize the blog baseline once without sending. Dry-run previews without writing or sending. Publish sends new posts and eligible retries to Mastodon only.
 *     tags: [Blog]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       $ref: '#/components/requestBodies/SiteFeedMode'
 *     responses:
 *       200:
 *         $ref: '#/components/responses/SiteFeedSuccess'
 *       400:
 *         $ref: '#/components/responses/SiteFeedInvalidMode'
 *       401:
 *         $ref: '#/components/responses/SiteFeedUnauthorized'
 *       409:
 *         $ref: '#/components/responses/SiteFeedConflict'
 *       500:
 *         $ref: '#/components/responses/SiteFeedStorageError'
 *       502:
 *         $ref: '#/components/responses/SiteFeedInvalidFeed'
 *       503:
 *         $ref: '#/components/responses/SiteFeedPending'
 */
router.post("/notes/webhook", webhook(processNoteFeed));
router.post("/blog/webhook", webhook(processBlogFeed));

function webhook(processFeed) {
    return async (req, res) => {
        if (!req.body || Object.keys(req.body).length !== 1 || !Object.hasOwn(req.body, "mode")) {
            return res.status(400).json({ error: "Provide only mode in a JSON object" });
        }
        try {
            const result = await processFeed(siteContainer(req), req.body.mode);
            const pending = result.actions.filter((action) => action.retryAt);
            if (result.mode === "publish" && pending.length) {
                const next = Math.min(...pending.map((action) => action.retryAt));
                res.status(503).set(
                    "Retry-After",
                    String(Math.max(1, Math.ceil((next - Date.now()) / 1000))),
                );
            }
            log.info("Site webhook", {
                path: req.path,
                mode: result.mode,
                initialized: result.initialized,
                baselineCount: result.baselineCount,
                actions: result.actions.length,
                pending: pending.length,
            });
            return res.json(result);
        } catch (error) {
            return sendFeedError(res, `${req.path} failed`, error);
        }
    };
}

/**
 * @openapi
 * /notes/syndication:
 *   get:
 *     summary: List confirmed copies of notes for u-syndication links
 *     description: Reads stored deliveries only. Returns one entry per note and successful destination with a validated public permalink. Older deliveries without a URL are omitted.
 *     tags: [Notes]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Confirmed copies, or an empty array if none are available
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 additionalProperties: false
 *                 required: [url, destination, syndicationUrl]
 *                 properties:
 *                   url:
 *                     type: string
 *                     format: uri
 *                     example: https://chrismcleod.dev/notes/202612211544/
 *                   destination:
 *                     type: string
 *                     enum: [mastodon, bluesky]
 *                     example: mastodon
 *                   syndicationUrl:
 *                     type: string
 *                     format: uri
 *                     example: https://social.lol/@chrisplusplus/123456789
 *       401:
 *         description: Missing or invalid Bearer token
 *       500:
 *         description: Storage or configuration error
 *       503:
 *         description: Storage temporarily unavailable
 *         headers:
 *           Retry-After:
 *             description: Seconds before retrying
 *             schema:
 *               type: integer
 */
router.get("/notes/syndication", async (req, res) => {
    try {
        return res.json(await listNoteSyndications(siteContainer(req)));
    } catch (error) {
        return sendFeedError(res, "Notes syndication lookup failed", error);
    }
});

function sendFeedError(res, message, error) {
    const failure = error instanceof SiteFeedError ? error : storageError(error);
    log.error(message, {
        status: failure.status,
        reason: failure.message,
        cosmosStatus: typeof error.code === "number" ? error.code : undefined,
    });
    if (failure.retryAfter) res.set("Retry-After", String(failure.retryAfter));
    return res.status(failure.status).json({ error: failure.message });
}

function storageError(error) {
    if (error.code === 429 || error.code === 503) {
        const seconds = Math.ceil(error.retryAfterInMs / 1000);
        return new SiteFeedError(
            503,
            "Cross-post storage temporarily unavailable",
            seconds > 0 ? seconds : 60,
        );
    }
    return new SiteFeedError(500, "Cross-post storage error");
}

export default router;
