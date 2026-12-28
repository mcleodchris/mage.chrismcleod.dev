import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { extractExifData, extractPngMetadata } from "../src/utils/exifExtractor.mjs";

// Deterministic 12 MP noisy pixels keep both encoded files large. Encoding is untimed.
const raw = { width: 4000, height: 3000, channels: 3 };
const pixels = Buffer.alloc(raw.width * raw.height * raw.channels);
let seed = 42;
for (let i = 0; i < pixels.length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    pixels[i] = seed >>> 24;
}

const dir = await mkdtemp(join(tmpdir(), "mage-metadata-"));
const median = (values) => values.sort((a, b) => a - b)[5];
try {
    for (const [format, extract] of [
        ["jpeg", extractExifData],
        ["png", extractPngMetadata],
    ]) {
        const file = join(dir, `image.${format}`);
        const image = sharp(pixels, { raw });
        if (format === "jpeg") {
            image
                .withExif({ IFD2: { DateTimeOriginal: "2026:12:01 01:02:03" } })
                .jpeg({ quality: 95 });
        }
        const { size } = await image.toFile(file);
        const elapsed = [];
        const wait = [];
        let errors = 0;
        for (let i = 0; i < 12; i++) {
            const start = performance.now();
            const tick = new Promise((resolve) =>
                setImmediate(() => resolve(performance.now() - start)),
            );
            let result;
            try {
                result = await extract(file);
            } catch (error) {
                // Prior to the fix the installed PNG module lacked the called read method.
                if (format !== "png" || !/pngMetadata.read is not a function/.test(error.message))
                    throw error;
                if (i) errors++;
            }
            const ms = performance.now() - start;
            const delay = await tick;
            if (format === "jpeg")
                assert.equal(result.DateTimeOriginal, Date.parse("2026-12-01T01:02:03Z") / 1000);
            if (i) {
                elapsed.push(ms);
                wait.push(delay);
            }
        }
        console.log({ format, size, errors, medianMs: median(elapsed), nextTurnMs: median(wait) });
    }
} finally {
    await rm(dir, { recursive: true, force: true });
}
