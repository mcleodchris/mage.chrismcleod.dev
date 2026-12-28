import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import imagesRouter from "../src/routes/images.mjs";
import createMicropubRouter from "../src/routes/micropub.mjs";
import log from "../src/utils/logger.mjs";
import swaggerSpec from "../src/utils/swaggerSpec.mjs";

const images = Array.from({ length: 5 }, (_, id) => ({ id: String(id) }));
const last = "/micropub/media?q=last";

async function setup(t, records = images) {
    const queries = [];
    function query({ query, parameters = [] }) {
        const args = Object.fromEntries(parameters.map(({ name, value }) => [name, value]));
        queries.push({ sql: query.replace(/\s+/g, " "), args });
        const offset = args["@offset"] ?? 0;
        return {
            async fetchAll() {
                if (records instanceof Error) throw records;
                return {
                    resources: records.slice(offset, offset + (args["@limit"] ?? records.length)),
                };
            },
        };
    }
    const app = express();
    app.set("env", "test");
    if (records instanceof Error) t.mock.method(log, "error", () => {});
    app.use((req, _, next) => {
        req.authenticated = true;
        req.database = { container: () => ({ items: { query } }) };
        next();
    });
    app.use("/images", imagesRouter);
    app.use("/micropub", createMicropubRouter({}));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const get = (path) => fetch(`http://127.0.0.1:${server.address().port}${path}`);
    return { get, queries };
}

const bounded = /ORDER BY c\.createdAt DESC OFFSET @offset LIMIT @limit/i;

test("bare list stays an array and pages use one lookahead row in Cosmos", async (t) => {
    const { get, queries } = await setup(t);
    assert.deepEqual(await (await get("/images/list")).json(), images);
    for (const offset of [0, 2, 4, 5]) {
        const page = await get(`/images/list?limit=2&offset=${offset}`);
        assert.deepEqual(await page.json(), {
            images: images.slice(offset, offset + 2),
            nextOffset: offset < 4 ? offset + 2 : null,
        });
        const { sql, args } = queries.at(-1);
        assert.match(sql, bounded);
        assert.deepEqual(args, { "@offset": offset, "@limit": 3 });
    }
    const exact = await get("/images/list?limit=5");
    assert.deepEqual(await exact.json(), { images, nextOffset: null });
    const parameters = swaggerSpec.paths["/images/list"].get.parameters;
    assert.deepEqual(parameters.map((p) => p.name).sort(), ["limit", "offset", "q"]);
});

test("the picker searches across the library before paging, with a bound term", async (t) => {
    const { get, queries } = await setup(t);
    const term = "June's #3 & 4";
    const response = await get(`/images/list?q=${encodeURIComponent(term)}`);
    assert.equal(response.status, 200);
    const [{ sql, args }] = queries;
    assert.match(sql, bounded);
    assert.ok(!sql.includes(term));
    assert.deepEqual(args, { "@offset": 0, "@limit": 49, "@q": term });
    for (const field of ["original", "creationDate", "createdAt", "alt"]) {
        assert.match(sql, new RegExp(`CONTAINS\\(c\\.${field},\\s*@q,\\s*true\\)`, "i"));
    }
});

test("invalid pages, search terms and indices never reach Cosmos", async (t) => {
    const { get, queries } = await setup(t);
    for (const query of [
        "limit=0",
        "limit=101",
        "limit=1&limit=2",
        "offset=-1",
        "offset=1.5",
        "offset=2147483648",
        "q=a&q=b",
        `q=${"x".repeat(201)}`,
    ]) {
        assert.equal((await get(`/images/list?${query}`)).status, 400, query);
    }
    for (const index of ["-1", "0abc", "2147483648"]) {
        assert.equal((await get(`/images/image/${index}`)).status, 400, index);
    }
    assert.equal(queries.length, 0);
});

test("indexed and last-upload lookups fetch just one row", async (t) => {
    const { get, queries } = await setup(t);
    for (const [path, offset] of [
        ["/images/image/3", 3],
        [last, 0],
    ]) {
        assert.deepEqual(await (await get(path)).json(), images[offset]);
        const { sql, args } = queries.at(-1);
        assert.match(sql, bounded);
        assert.deepEqual(args, { "@offset": offset, "@limit": 1 });
    }
    assert.equal(queries.length, 2);
    assert.equal((await get("/images/image/5")).status, 404);
    const empty = await setup(t, []);
    assert.equal((await empty.get(last)).status, 404);
});

test("Cosmos failures do not look like an empty library or a missing image", async (t) => {
    const { get } = await setup(t, new Error("database unavailable"));
    for (const path of ["/images/list", "/images/list?limit=1", "/images/image/0", last]) {
        assert.ok((await get(path)).status >= 500, path);
    }
});
