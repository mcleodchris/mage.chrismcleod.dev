import assert from "node:assert/strict";
import router from "../src/routes/images.mjs";
import { getLastUploadedImage } from "../src/utils/micropubHandlers.mjs";

const widths = [320, 570, 650, 820, 960, 1200];
const library = Array.from({ length: 1000 }, (_, i) => ({
    id: String(i),
    original: `https://example.test/images/${i}.jpg`,
    createdAt: new Date(Date.UTC(2026, 0, 1) - 1000 * i).toISOString(),
    metadata: Object.fromEntries(
        ["avif", "webp", "jpeg"].map((format) => [
            format,
            widths.map((width) => ({
                width,
                height: width / 2,
                url: `https://example.test/images/resized/${i}-${width}.${format}`,
            })),
        ]),
    ),
}));

let rows;
function query({ query, parameters = [] }) {
    const args = Object.fromEntries(parameters.map(({ name, value }) => [name, value]));
    const offset = args["@offset"] ?? 0;
    const limit = query.includes("LIMIT @limit") ? args["@limit"] : library.length;
    return {
        fetchAll: async () => {
            const resources = library.slice(offset, offset + limit);
            rows = resources.length;
            // Include JSON decoding of database results, excluding remote service time.
            return { resources: JSON.parse(JSON.stringify(resources)) };
        },
    };
}

const container = { items: { query } };
for (const url of ["/list", "/image/750", "/media"]) {
    const samples = [];
    let bytes;
    for (let i = 0; i < 12; i++) {
        const req = {
            url,
            method: "GET",
            authenticated: true,
            container,
            database: { container: () => container },
            query:
                url === "/media"
                    ? { q: "last" }
                    : url === "/list"
                      ? { limit: "48", offset: "0" }
                      : {},
        };
        const start = performance.now();
        const result = await new Promise((resolve, reject) => {
            const res = { json: (data) => resolve(JSON.stringify(data)) };
            if (url === "/media") getLastUploadedImage(req, res).catch(reject);
            else router(req, res, reject);
        });
        if (i) samples.push(performance.now() - start);
        bytes = Buffer.byteLength(result);
        const body = JSON.parse(result);
        const images = body.images ?? body;
        if (url === "/list") assert.deepEqual(images, library.slice(0, body.images ? 48 : 1000));
        else assert.deepEqual(body, library[url === "/media" ? 0 : 750]);
    }
    console.log({ url, rows, bytes, medianMs: samples.sort((a, b) => a - b)[5] });
}
