import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import log from "../src/utils/logger.mjs";

const baseUrl = "https://images.example.test";
const captured = "2024-12-18T14:15:16.000Z";

// Insert a valid tEXt chunk after the PNG signature and IHDR.
function withText(png, key, value) {
    const data = Buffer.from(`tEXt${key}\0${value}`);
    const chunk = Buffer.alloc(data.length + 8);
    chunk.writeUInt32BE(data.length - 4);
    data.copy(chunk, 4);
    chunk.writeUInt32BE(crc32(data), data.length + 4);
    return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

function mockBunny(t, failure) {
    const state = { paths: [], peak: 0, events: [] };
    let active = 0;
    t.mock.method(https, "request", ({ path, method }, respond) => {
        assert.equal(method, "PUT");
        state.paths.push(path);
        state.peak = Math.max(state.peak, ++active);
        const fail = failure && state.paths.length === 2;
        return new Writable({
            write(_chunk, _encoding, done) {
                done();
            },
            final(done) {
                if (fail && failure instanceof Error) return done(failure);
                const response = Readable.from(["{}"]);
                response.statusCode = fail ? failure : 201;
                response.on("end", () => {
                    active--;
                    state.events.push("PUT");
                });
                respond(response);
                done();
            },
        });
    });
    return state;
}

test("Micropub media uploads", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mage-media-"));
    const env = process.env;
    t.after(async () => {
        process.env = env;
        await rm(dir, { recursive: true, force: true });
    });
    // fileHandler resolves SAVE_PATH once at import time.
    process.env = {
        ...env,
        SAVE_PATH: relative(process.cwd(), dir),
        BASE_URL: baseUrl,
        UPLOAD_PATH: "images/",
    };
    const { handleUpload } = await import("../src/utils/micropubHandlers.mjs");
    for (const level of ["info", "warn", "error"]) t.mock.method(log, level, () => {});

    const jpeg = await sharp({
        create: { width: 1200, height: 32, channels: 3, background: "blue" },
    })
        .withExif({ IFD0: { Make: "Mage" }, IFD2: { DateTimeOriginal: "2024:12:18 14:15:16" } })
        .jpeg()
        .toBuffer();

    async function setup(t, { failure, png } = {}) {
        const bunny = mockBunny(t, failure);
        t.after(async () => assert.deepEqual(await readdir(dir, { recursive: true }), ["resized"]));
        const format = png ? "png" : "jpeg";
        const path = join(dir, `input.${format}`);
        await writeFile(path, png ?? jpeg);
        const create = t.mock.fn(async () => {
            bunny.events.push("Cosmos");
            return { resource: { id: "image" } };
        });
        const req = {
            authenticated: true,
            file: { path, originalname: `photo.${format}`, mimetype: `image/${format}` },
            bunnyStorageConfig: { storageZone: "zone", accessKey: "test" },
            container: { items: { create } },
        };
        const res = {
            setHeader: t.mock.fn(),
            status: t.mock.fn(() => res),
            end: () => bunny.events.push("end"),
        };
        return { bunny, create, res, upload: () => handleUpload(req, res) };
    }

    await t.test("limits PUTs to four and persists metadata before returning 201", async (t) => {
        const { bunny, create, res, upload } = await setup(t);
        await upload();
        assert.equal(bunny.peak, 4);
        assert.deepEqual(bunny.events, [...Array(19).fill("PUT"), "Cosmos", "end"]);
        const [{ original, metadata, createdAt, creationDate, exifData }] =
            create.mock.calls[0].arguments;
        assert.equal(new Date(createdAt).toISOString(), createdAt);
        assert.equal(creationDate, captured);
        assert.equal(exifData.Make, "Mage");
        assert.equal(exifData.DateTimeOriginal, Date.parse(captured) / 1000);
        const urls = [
            original,
            ...Object.values(metadata)
                .flat()
                .map((size) => size.url),
        ];
        const uploaded = bunny.paths.map((path) => path.replace("/zone/images", baseUrl));
        assert.equal(new Set(uploaded).size, 19);
        assert.deepEqual(uploaded.sort(), urls.sort());
        assert.deepEqual(res.setHeader.mock.calls[0].arguments, ["Location", original]);
        assert.deepEqual(res.status.mock.calls[0].arguments, [201]);
    });

    const png = await sharp(jpeg).resize(32).png().toBuffer();
    for (const [label, input, expected] of [
        ["creation_time", withText(png, "creation_time", captured), captured],
        ["Creation Time", withText(png, "Creation Time", captured), captured],
        ["invalid date", withText(png, "Creation Time", "bad date")],
        ["missing date", png],
    ]) {
        await t.test(`uploads a PNG with ${label}`, async (t) => {
            const { create, res, upload } = await setup(t, { png: input });
            const start = new Date().toISOString();
            await upload();
            assert.deepEqual(res.status.mock.calls[0].arguments, [201]);
            const [{ creationDate, createdAt }] = create.mock.calls[0].arguments;
            if (expected) assert.equal(creationDate, expected);
            else {
                assert.equal(new Date(creationDate).toISOString(), creationDate);
                assert.ok(creationDate >= start && creationDate <= createdAt);
            }
        });
    }

    for (const failure of [503, new Error("connection reset")]) {
        await t.test(`rejects ${failure} without publishing metadata`, async (t) => {
            const { create, res, upload } = await setup(t, { failure });
            await assert.rejects(upload(), failure instanceof Error ? failure : /503/);
            assert.equal(create.mock.callCount(), 0);
            assert.equal(res.status.mock.callCount(), 0);
        });
    }

    await t.test("does not return 201 when Cosmos fails", async (t) => {
        const { create, res, upload } = await setup(t);
        create.mock.mockImplementation(async () => {
            throw new Error("Cosmos unavailable");
        });
        await assert.rejects(upload(), /Cosmos unavailable/);
        assert.equal(res.status.mock.callCount(), 0);
    });
});
