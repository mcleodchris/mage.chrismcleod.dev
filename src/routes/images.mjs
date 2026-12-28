import express from "express";
import { getImageData } from "../utils/imageList.mjs";

const router = express.Router();

router.use((req, _, next) => {
    req.container = req.database.container(process.env.COSMOS_CONTAINER || "images");
    next();
});

function validOffset(value) {
    return typeof value === "string" && /^\d+$/.test(value) && Number(value) <= 2147483647;
}

/**
 * @openapi
 * components:
 *   schemas:
 *     Image:
 *       type: object
 *       properties:
 *         id: { type: string }
 *         original: { type: string, format: uri }
 *         metadata: { type: object }
 *         createdAt: { type: string, format: date-time }
 *         creationDate: { type: string, format: date-time }
 *         alt: { type: string }
 * /images/list:
 *   get:
 *     summary: List uploads newest first, optionally searching and paging
 *     tags: [Images]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 48 }
 *       - in: query
 *         name: offset
 *         schema: { type: integer, minimum: 0, maximum: 2147483647, default: 0 }
 *       - in: query
 *         name: q
 *         description: Case-insensitive substring of original URL, date or alt text
 *         schema: { type: string, maxLength: 200 }
 *     responses:
 *       200:
 *         description: A page when any listed parameter is supplied, otherwise the legacy array
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - type: array
 *                   items: { $ref: '#/components/schemas/Image' }
 *                 - type: object
 *                   required: [images, nextOffset]
 *                   properties:
 *                     images:
 *                       type: array
 *                       items: { $ref: '#/components/schemas/Image' }
 *                     nextOffset: { type: integer, nullable: true }
 *       400:
 *         description: Invalid page or search parameters
 */
router.get("/list", async (req, res) => {
    const params = req.query;
    if (params.limit === undefined && params.offset === undefined && params.q === undefined) {
        return res.json(await getImageData(req.container));
    }

    const { offset = "0", limit = "48", q = "" } = params;
    if (
        !validOffset(offset) ||
        !validOffset(limit) ||
        Number(limit) < 1 ||
        Number(limit) > 100 ||
        typeof q !== "string" ||
        q.length > 200
    ) {
        return res.status(400).json({ error: "Invalid image page or search parameters" });
    }

    // A single extra row tells the client whether there's another page without a count query.
    const size = Number(limit);
    const images = await getImageData(req.container, {
        offset: Number(offset),
        limit: size + 1,
        q: q.trim(),
    });
    return res.json({
        images: images.slice(0, size),
        nextOffset: images.length > size ? Number(offset) + size : null,
    });
});

/**
 * @openapi
 * /images/image/{index}:
 *   get:
 *     summary: Retrieve an upload by zero-based index, newest first
 *     tags: [Images]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: index
 *         required: true
 *         schema: { type: integer, minimum: 0, maximum: 2147483647 }
 *     responses:
 *       200:
 *         description: The image data
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Image' }
 *       400:
 *         description: Invalid index
 *       404:
 *         description: Image not found
 */
router.get("/image/:index", async (req, res) => {
    if (!validOffset(req.params.index)) return res.status(400).json({ error: "Invalid index" });
    const [image] = await getImageData(req.container, {
        offset: Number(req.params.index),
        limit: 1,
    });
    if (!image) return res.status(404).json({ error: "Image not found" });
    return res.json(image);
});

export default router;
