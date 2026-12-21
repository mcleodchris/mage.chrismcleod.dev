import express from "express";
import log from "../utils/logger.mjs";
import { listNoteSyndications, NoteFeedError, processNoteFeed } from "../utils/noteFeedHandler.mjs";

const router = express.Router();

function notesContainer(req) {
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
 *     NotesResult:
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
 * /notes/webhook:
 *   post:
 *     summary: Process the chrismcleod.dev notes feed for Bridgy
 *     description: Initialize once without sending. Dry-run previews without writing or sending. Publish sends new notes and eligible retries only. Successful deliveries remain sent even if Bridgy supplies no usable permalink.
 *     tags: [Notes]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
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
 *     responses:
 *       200:
 *         description: Baseline, preview or completed delivery
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/NotesResult'
 *       400:
 *         description: Invalid or missing mode
 *       401:
 *         description: Missing or invalid Bearer token
 *       409:
 *         description: Missing baseline on publish or concurrent initialization
 *       500:
 *         description: Storage or configuration error
 *       502:
 *         description: Unavailable or invalid notes feed
 *       503:
 *         description: Pending deliveries, rate limit or temporary failure. Retry after the indicated delay.
 *         headers:
 *           Retry-After:
 *             schema:
 *               type: integer
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - $ref: '#/components/schemas/NotesResult'
 *                 - type: object
 *                   required: [error]
 *                   properties:
 *                     error:
 *                       type: string
 */
router.post("/webhook", async (req, res) => {
    if (!req.body || Object.keys(req.body).length !== 1 || !Object.hasOwn(req.body, "mode")) {
        return res.status(400).json({ error: "Provide only mode in a JSON object" });
    }
    try {
        const result = await processNoteFeed(notesContainer(req), req.body.mode);
        const pending = result.actions.filter((action) => action.retryAt);
        if (result.mode === "publish" && pending.length) {
            const next = Math.min(...pending.map((action) => action.retryAt));
            res.status(503).set(
                "Retry-After",
                String(Math.max(1, Math.ceil((next - Date.now()) / 1000))),
            );
        }
        log.info("Notes webhook", {
            mode: result.mode,
            initialized: result.initialized,
            baselineCount: result.baselineCount,
            actions: result.actions.length,
            pending: pending.length,
        });
        return res.json(result);
    } catch (error) {
        return sendNotesError(res, "Notes webhook failed", error);
    }
});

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
router.get("/syndication", async (req, res) => {
    try {
        return res.json(await listNoteSyndications(notesContainer(req)));
    } catch (error) {
        return sendNotesError(res, "Notes syndication lookup failed", error);
    }
});

function sendNotesError(res, message, error) {
    const failure = error instanceof NoteFeedError ? error : storageError(error);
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
        return new NoteFeedError(
            503,
            "Notes storage temporarily unavailable",
            seconds > 0 ? seconds : 60,
        );
    }
    return new NoteFeedError(500, "Notes storage error");
}

export default router;
