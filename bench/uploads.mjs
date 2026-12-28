import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";

const source = resolve(process.argv[2] || "avatar.png");
const dir = await mkdtemp(join(tmpdir(), "mage-uploads-"));
const cwd = process.cwd();
const delay = 25;
const samples = [];

try {
    process.chdir(dir);
    await mkdir("saved");
    Object.assign(process.env, { SAVE_PATH: "saved", LOG_LEVEL: "error" });
    const { handleUpload } = await import("../src/utils/micropubHandlers.mjs");

    for (let i = 0; i < 8; i++) {
        const path = join(dir, "input");
        await copyFile(source, path);
        let first;
        let last;
        let active = 0;
        let peak = 0;
        let count = 0;
        let saved;
        https.request = (_options, respond) => {
            first ??= performance.now();
            peak = Math.max(peak, ++active);
            count++;
            const request = new Writable({ write: (_chunk, _encoding, done) => done() });
            request.on("finish", () => {
                setTimeout(() => {
                    active--;
                    last = performance.now();
                    respond(Object.assign(Readable.from([]), { statusCode: 201 }));
                }, delay);
            });
            return request;
        };
        async function create(image) {
            saved = image;
            return { resource: image };
        }
        const req = {
            authenticated: true,
            file: {
                path,
                originalname: basename(source),
                mimetype: /\.png$/i.test(source) ? "image/png" : "image/jpeg",
            },
            bunnyStorageConfig: { storageZone: "test", accessKey: "dummy" },
            container: { items: { create } },
        };
        const start = performance.now();
        const status = await handleUpload(req, {
            setHeader() {},
            status: (code) => ({ end: () => code }),
        });
        const total = performance.now() - start;
        assert.equal(status, 201);
        assert.equal(active, 0);
        assert.equal(count, Object.values(saved.metadata).flat().length + 1);
        if (i) samples.push({ total, transfer: last - first, peak, count });
    }
} finally {
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
}

const median = (key) => samples.map((s) => s[key]).sort((a, b) => a - b)[3];
console.log({
    delay,
    peak: median("peak"),
    puts: median("count"),
    transferMs: median("transfer"),
    handlerMs: median("total"),
});
