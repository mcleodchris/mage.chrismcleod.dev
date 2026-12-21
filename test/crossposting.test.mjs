import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { authenticate } from "../src/middleware/auth.mjs";
import notesRouter from "../src/routes/notes.mjs";
import log from "../src/utils/logger.mjs";
import { processNoteFeed } from "../src/utils/noteFeedHandler.mjs";
import { processPhotoFeed } from "../src/utils/photoFeedHandler.mjs";
import swaggerSpec from "../src/utils/swaggerSpec.mjs";

const notesFeed = "https://chrismcleod.dev/follow/notes/feed.json";
const photoFeed = "https://chrismcleod.photos/feed.json";
const webmention = "https://brid.gy/publish/webmention";
const now = Date.parse("2026-06-01T10:00:00Z");
const minute = 60_000;

function note(offset) {
    const published = new Date(now + offset * minute).toISOString();
    const id = `/notes/${published.replace(/\D/g, "").slice(0, 12)}/`;
    return { id, url: `https://chrismcleod.dev${id}`, date_published: published };
}

// Emulate point reads, snapshots and conditional writes across independent requests.
function cosmos(key = "id") {
    const docs = new Map();
    let revision = 0;
    const write = (doc) => {
        const saved = JSON.parse(JSON.stringify({ ...doc, _etag: String(++revision) }));
        docs.set(doc.id, saved);
        return { resource: structuredClone(saved) };
    };
    return {
        docs,
        read: async () => ({ resource: { partitionKey: { paths: [`/${key}`] } } }),
        items: {
            async create(doc) {
                assert.doesNotMatch(doc.id, /[\\/?#]/);
                if (docs.has(doc.id)) throw Object.assign(new Error("Conflict"), { code: 409 });
                return write(doc);
            },
            query({ query, parameters }) {
                const args = Object.fromEntries(parameters.map(({ name, value }) => [name, value]));
                const resources = [...docs.values()].filter((doc) => {
                    if (query.includes("c.id = @id")) return doc.id === args["@id"];
                    return (
                        doc.type === "note" &&
                        doc.source === args["@source"] &&
                        (doc.state !== "sent" || args["@urls"].includes(doc.url))
                    );
                });
                return { fetchAll: async () => ({ resources: structuredClone(resources) }) };
            },
        },
        item(id, partition) {
            return {
                async read() {
                    const doc = docs.get(id);
                    if (doc) assert.equal(partition, doc[key]);
                    return { resource: structuredClone(doc) };
                },
                async replace(doc, { accessCondition }) {
                    assert.equal(id, doc.id);
                    assert.equal(partition, docs.get(id)[key]);
                    assert.equal(accessCondition.type, "IfMatch");
                    if (accessCondition.condition !== docs.get(id)._etag)
                        throw Object.assign(new Error("Stale version"), { code: 412 });
                    return write(doc);
                },
            };
        },
    };
}

function setup(t, key) {
    t.mock.timers.enable({ apis: ["Date"], now });
    const logs = [];
    for (const method of ["info", "warn", "error", "log"]) {
        t.mock.method(log, method, (...args) => logs.push(JSON.stringify(args)));
    }
    const container = cosmos(key);
    const feed = {
        version: "https://jsonfeed.org/version/1.1",
        feed_url: notesFeed,
        items: [note(-1)],
    };
    const posts = [];
    const fake = {
        feed: () => Response.json(feed),
        send: () => new Response(null, { status: 201 }),
    };
    t.mock.method(globalThis, "fetch", async (url, options = {}) => {
        if (url === notesFeed || url === photoFeed) return fake.feed(url, options);
        posts.push({ url, ...options });
        return fake.send(options.body.get("target").split("/").at(-1));
    });
    const run = (mode) => processNoteFeed(container, mode);
    const advance = (ms) => t.mock.timers.tick(ms);
    return { container, feed, posts, fake, run, advance, logs };
}

async function initialized(t, key) {
    const env = setup(t, key);
    await env.run("initialize");
    env.advance(2 * minute);
    env.feed.items.unshift(note(1));
    return env;
}

test("a missing baseline blocks publishing, dry-run is read-only and initialization is one-time", async (t) => {
    const { container, feed, posts, run, advance } = setup(t);
    feed.items.push(note(1));
    await assert.rejects(run("publish"), { status: 409 });
    assert.deepEqual(await run("dry-run"), {
        mode: "dry-run",
        initialized: false,
        baselineCount: 2,
        actions: [],
    });
    assert.equal(container.docs.size, 0);
    const first = await run("initialize");
    assert.equal(first.initialized, true);
    assert.equal(first.baselineCount, 2);
    assert.equal(container.docs.size, 1);
    const before = structuredClone(container.docs);
    advance(4 * minute);
    // Previously unseen history, a changed publication date, a future entry and a new note.
    feed.items.push(note(-30), note(10), note(3));
    feed.items.push({ ...note(-60), date_published: note(2).date_published });
    feed.items[0].date_published = note(2).date_published;
    assert.deepEqual(await run("initialize"), first);
    const preview = await run("dry-run");
    assert.deepEqual(
        preview.actions.map((a) => [a.url, a.outcome]),
        [
            [note(3).url, "would-send"],
            [note(3).url, "would-send"],
        ],
    );
    assert.deepEqual(container.docs, before);
    assert.equal(posts.length, 0);
    assert.equal((await run("publish")).actions.length, 2);
    assert.equal(posts.length, 2);
});

test("concurrent initialization cannot overwrite the baseline or publish", async (t) => {
    const { run, posts, container } = setup(t);
    const results = await Promise.allSettled([run("initialize"), run("initialize")]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.find((r) => r.reason)?.reason.status, 409);
    assert.equal(container.docs.size, 1);
    assert.equal(posts.length, 0);
});

test("uses the canonical URL only, accepts 200 and 201, ignores edits and duplicate entries", async (t) => {
    const { run, posts, fake, feed, container } = await initialized(t, "source");
    fake.send = (dest) => new Response(null, { status: dest === "mastodon" ? 200 : 201 });
    feed.items[0]._posse = { bluesky: "ignored" };
    feed.items.push({ ...note(1), id: "different-id" });
    const result = await run("publish");
    assert.deepEqual(
        result.actions.map((a) => a.outcome),
        ["sent", "sent"],
    );
    assert.equal(posts.length, 2);
    for (const [index, dest] of ["mastodon", "bluesky"].entries()) {
        const request = posts[index];
        assert.equal(request.url, webmention);
        assert.equal(request.method, "POST");
        assert.equal(request.redirect, "error");
        assert.ok(request.signal instanceof AbortSignal);
        assert.deepEqual(request.headers, { "Content-Type": "application/x-www-form-urlencoded" });
        assert.deepEqual(
            [...request.body],
            [
                ["source", note(1).url],
                ["target", `https://brid.gy/publish/${dest}`],
            ],
        );
    }
    const before = structuredClone(container.docs);
    feed.items = [
        { ...note(1), id: "edited", content_html: "edit", date_modified: note(2).date_published },
    ];
    assert.deepEqual((await run("publish")).actions, []);
    assert.deepEqual(container.docs, before);
    assert.equal(posts.length, 2);
});

test("simultaneous deliveries and simultaneous retries can claim each destination only once", async (t) => {
    const { run, posts, fake, container, advance } = await initialized(t, "type");
    fake.send = () => new Response(null, { status: 502 });
    const race = () => Promise.all(Array.from({ length: 8 }, () => run("publish")));
    await race();
    assert.equal(posts.length, 2);
    assert.equal(new Set(posts.map((p) => p.body.get("target"))).size, 2);
    advance(minute);
    fake.send = () => new Response(null, { status: 201 });
    await race();
    assert.equal(posts.length, 4);
    assert.equal(
        [...container.docs.values()].filter((d) => d.state === "sent" && d.attempts === 2).length,
        2,
    );
});

test("a network failure retries independently with backoff even after leaving the feed", async (t) => {
    const { run, posts, fake, feed, advance, logs } = await initialized(t);
    fake.send = (dest) => {
        if (dest === "bluesky") throw new Error("private-credential");
        return new Response(null, { status: 201 });
    };
    const { actions } = await run("publish");
    assert.deepEqual(
        actions.map((a) => a.outcome),
        ["sent", "failed"],
    );
    assert.equal(actions[1].error, "network");
    feed.items = [note(-1)];
    assert.equal((await run("publish")).actions[0].outcome, "deferred");
    assert.equal(posts.length, 2);
    advance(minute);
    assert.equal((await run("dry-run")).actions[0].outcome, "would-retry");
    fake.send = () => new Response("private-credential", { status: 503 });
    const second = await run("publish");
    assert.equal(second.actions[0].retryAt, Date.now() + 2 * minute);
    advance(2 * minute);
    fake.send = () => new Response(null, { status: 200 });
    assert.equal((await run("publish")).actions[0].outcome, "sent");
    assert.deepEqual((await run("publish")).actions, []);
    assert.deepEqual(
        posts.map((p) => p.body.get("target").split("/").at(-1)),
        ["mastodon", "bluesky", "bluesky", "bluesky"],
    );
    assert.doesNotMatch(logs.join(""), /private-credential/);
});

test("429 and Retry-After pause just that destination across notes and deliveries", async (t) => {
    const { run, posts, fake, feed, advance } = await initialized(t);
    feed.items.push(note(2));
    fake.send = (dest) =>
        dest === "mastodon"
            ? new Response(null, { status: 429, headers: { "Retry-After": "180" } })
            : new Response(null, { status: 201 });
    const result = await run("publish");
    assert.deepEqual(
        result.actions.map((a) => a.outcome),
        ["failed", "sent", "deferred", "sent"],
    );
    advance(minute);
    feed.items.push(note(3));
    await run("publish");
    assert.equal(posts.length, 4);
    assert.equal(posts.filter((p) => p.body.get("target").endsWith("/mastodon")).length, 1);
    advance(2 * minute);
    fake.send = () => new Response(null, { status: 201 });
    const retried = await run("publish");
    assert.equal(retried.actions.length, 3);
    assert.ok(retried.actions.every((a) => a.destination === "mastodon" && a.outcome === "sent"));
});

test("overlapping webhooks respect a 429 received after both calls planned their work", async (t) => {
    const { run, posts, fake, feed, advance } = await initialized(t, "url");
    const mastodonStarted = Promise.withResolvers();
    const blueskyStarted = Promise.withResolvers();
    const rateLimit = Promise.withResolvers();
    const finishBluesky = Promise.withResolvers();
    let mastodonCalls = 0;
    fake.send = async (destination) => {
        if (destination === "mastodon" && ++mastodonCalls === 1) {
            mastodonStarted.resolve();
            await rateLimit.promise;
            return new Response(null, { status: 429, headers: { "Retry-After": "180" } });
        }
        if (destination === "bluesky") {
            blueskyStarted.resolve();
            await finishBluesky.promise;
        }
        return new Response(null, { status: 201 });
    };

    const first = run("publish");
    await mastodonStarted.promise;
    feed.items.push(note(2));
    const second = run("publish");
    await blueskyStarted.promise;
    rateLimit.resolve();
    await first;
    finishBluesky.resolve();
    const result = await second;
    assert.equal(mastodonCalls, 1);
    assert.equal(posts.length, 3);
    assert.deepEqual(
        result.actions.find((a) => a.url === note(2).url && a.destination === "mastodon"),
        {
            url: note(2).url,
            destination: "mastodon",
            outcome: "deferred",
            retryAt: Date.now() + 3 * minute,
        },
    );
    advance(3 * minute - 1);
    await run("publish");
    assert.equal(mastodonCalls, 1);
    advance(1);
    await run("publish");
    assert.equal(mastodonCalls, 3);
    assert.equal(posts.length, 5);
});

test("a stale destination read cannot replace a newer cooldown", async (t) => {
    const { container, run, feed, fake, advance, posts } = await initialized(t);
    await run("publish");
    const id = "notes-destination-mastodon";
    const idle = structuredClone(container.docs.get(id));
    feed.items.push(note(2));
    fake.send = (destination) =>
        destination === "mastodon"
            ? new Response(null, { status: 429, headers: { "Retry-After": "180" } })
            : new Response(null, { status: 201 });
    await run("publish");
    const limited = structuredClone(container.docs.get(id));
    assert.equal(limited.retryAt, Date.now() + 3 * minute);

    advance(minute);
    feed.items.push(note(3));
    const item = container.item;
    container.item = (docId, partition) => {
        const ref = item(docId, partition);
        if (docId === id) ref.read = async () => ({ resource: idle });
        return ref;
    };
    const result = await run("publish");
    assert.equal(
        result.actions.find((a) => a.url === note(3).url && a.destination === "mastodon").outcome,
        "busy",
    );
    assert.deepEqual(container.docs.get(id), limited);
    assert.equal(posts.filter((p) => p.body.get("target").endsWith("/mastodon")).length, 2);
});

test("timeout and client errors stay pending; a crashed worker's lease can expire", async (t) => {
    const { run, posts, fake, container, advance } = await initialized(t);
    fake.send = (dest) => {
        if (dest === "mastodon") throw new DOMException("timeout", "TimeoutError");
        return new Response(null, { status: 400 });
    };
    const { actions } = await run("publish");
    assert.equal(actions[0].error, "timeout");
    assert.equal(actions[1].retryAt, Date.now() + 60 * minute);
    const interrupted = [...container.docs.values()].find(
        (d) => d.type === "note" && d.destination === "mastodon",
    );
    interrupted.state = "sending";
    interrupted.retryAt = Date.now() + 90_000;
    container.docs.get("notes-destination-mastodon").retryAt = interrupted.retryAt;
    advance(minute);
    await run("publish");
    assert.equal(posts.length, 2);
    advance(30_000);
    fake.send = () => new Response(null, { status: 200 });
    await run("publish");
    assert.equal(posts.length, 3);
    assert.equal(interrupted.destination, "mastodon");
    assert.equal(container.docs.get(interrupted.id).state, "sent");
});

test("a lost result write leaves both destinations recoverable after feed rotation", async (t) => {
    const { container, posts, fake, feed, run, advance, logs } = await initialized(
        t,
        "partitionKey",
    );
    const item = container.item;
    container.item = (...args) => {
        const ref = item(...args);
        return {
            ...ref,
            async replace(doc, options) {
                if (doc.state === "sent") throw new Error("write lost");
                return ref.replace(doc, options);
            },
        };
    };
    await assert.rejects(run("publish"), /write lost/);
    assert.equal(posts.length, 1);
    container.item = item;
    feed.items = [note(-1)];
    fake.send = (destination) => {
        if (destination === "bluesky") return new Response(null, { status: 201 });
        return Response.json(
            {
                error: "You've already published that page",
                original: { url: "https://example.org/private-post" },
            },
            { status: 400 },
        );
    };
    const pending = await run("publish");
    assert.deepEqual(
        pending.actions.map((a) => a.outcome),
        ["deferred", "sent"],
    );
    assert.equal(posts[1].body.get("source"), note(1).url);
    assert.equal(posts[1].body.get("target"), "https://brid.gy/publish/bluesky");
    advance(90_000);
    const retried = await run("publish");
    assert.deepEqual(
        retried.actions.map((a) => a.outcome),
        ["already-published"],
    );
    assert.equal(posts[0].body.toString(), posts[2].body.toString());
    assert.deepEqual((await run("publish")).actions, []);
    assert.equal(posts.length, 3);
    assert.doesNotMatch(
        logs.join("") + JSON.stringify([...container.docs.values()]),
        /private-post/,
    );
});

test("a duplicate message without the original post is still a failure", async (t) => {
    const { fake, run } = await initialized(t);
    fake.send = () =>
        Response.json({ error: "You've already published that page" }, { status: 400 });
    const result = await run("publish");
    assert.deepEqual(
        result.actions.map((a) => a.outcome),
        ["failed", "failed"],
    );
});

test("malformed feeds cannot establish a baseline or partially publish", async (t) => {
    const { run, fake, feed, container, posts, advance } = setup(t);
    const good = fake.feed;
    for (const body of [
        "{",
        "null",
        "{}",
        JSON.stringify({ ...feed, items: [] }),
        JSON.stringify({ ...feed, items: {} }),
        JSON.stringify({ ...feed, feed_url: photoFeed }),
    ]) {
        fake.feed = () => new Response(body);
        await assert.rejects(run("initialize"), { status: 502 });
    }
    assert.equal(container.docs.size, 0);
    fake.feed = good;
    await run("initialize");
    advance(2 * minute);
    const { url } = note(2);
    const invalid = [
        null,
        { id: "" },
        { id: 1 },
        { url: undefined },
        { url: [url] },
        { date_published: "yesterday" },
        { date_published: "2026-02-30T00:00:00Z" },
        { date_published: undefined },
        ...[
            url.replace("https:", "http:"),
            url.replace(".dev/", ".dev.evil/"),
            url.replace(".dev/", ".dev@evil.test/"),
            url.replace(".dev/", ".dev:8080/"),
            url.replace("/notes/", "/blog/"),
            url.replace("/notes/", "/notes/%2e%2e/"),
            url.replace("/notes/", "/photos/../notes/"),
            url.replace("202606011002", "bad"),
            url.replace("202606011002", "202602301002"),
            url.replace("202606011002", "202605302465"),
            `${url}?token=value`,
            `${url}#fragment`,
            `${url}extra`,
        ].map((url) => ({ url })),
    ];
    for (const fields of invalid) {
        feed.items = [note(1), fields && { ...note(2), ...fields }];
        await assert.rejects(run("publish"), { status: 502 });
    }
    assert.equal(container.docs.size, 1);
    assert.equal(posts.length, 0);
});

test("feed network failures and HTTP errors fail closed and honor HTTP-date Retry-After", async (t) => {
    const { run, fake, posts, container } = await initialized(t);
    const before = structuredClone(container.docs);
    fake.feed = () => {
        throw new Error("network");
    };
    await assert.rejects(run("publish"), { status: 502 });
    fake.feed = () => new Response(null, { status: 500 });
    await assert.rejects(run("publish"), { status: 502 });
    fake.feed = () =>
        new Response(null, {
            status: 429,
            headers: { "Retry-After": new Date(Date.now() + 3 * minute).toUTCString() },
        });
    await assert.rejects(run("publish"), { status: 503, retryAfter: 180 });
    assert.deepEqual(container.docs, before);
    assert.equal(posts.length, 0);
});

test("corrupt baselines and invalid stored sources cannot trigger a send", async (t) => {
    const { run, posts, container } = await initialized(t);
    const baseline = container.docs.get("notes-baseline");
    container.docs.set(baseline.id, { ...baseline, initializedAt: "invalid" });
    await assert.rejects(run("publish"), { status: 500 });
    container.docs.set(baseline.id, baseline);
    const blocked = {
        id: "note-202606011001-bluesky",
        source: "chrismcleod.dev",
        type: "note",
        destination: "bluesky",
        state: "failed",
        datePublished: note(1).date_published,
        url: "https://example.org/",
    };
    await container.items.create(blocked);
    await assert.rejects(run("publish"), { status: 500 });
    assert.equal(posts.length, 0);
});

test("an interrupted enqueue sends nothing and recovers both destinations after feed rotation", async (t) => {
    const { container, feed, run, posts } = await initialized(t);
    feed.items.push(note(2));
    const create = container.items.create;
    container.items.create = async (doc) => {
        if (doc.url === note(2).url && doc.destination === "bluesky") {
            throw new Error("Cosmos unavailable");
        }
        return create(doc);
    };
    await assert.rejects(run("publish"), /Cosmos unavailable/);
    assert.equal(posts.length, 0);
    const queued = [...container.docs.values()].filter((doc) => doc.type === "note");
    assert.equal(queued.length, 3);
    assert.ok(queued.every((doc) => doc.state === "waiting" && doc.attempts === 0));

    feed.items = [note(-1)];
    const before = structuredClone(container.docs);
    const preview = await run("dry-run");
    assert.deepEqual(
        preview.actions.find((a) => a.url === note(2).url && a.destination === "bluesky"),
        { url: note(2).url, destination: "bluesky", outcome: "would-send" },
    );
    assert.deepEqual(container.docs, before);
    assert.equal(posts.length, 0);

    await assert.rejects(run("publish"), /Cosmos unavailable/);
    assert.equal(posts.length, 0);
    container.items.create = create;
    await run("publish");
    assert.deepEqual((await run("publish")).actions, []);
    assert.deepEqual(
        posts.map(({ body }) => [body.get("source"), body.get("target")]).sort(),
        [note(1), note(2)].flatMap(({ url }) => [
            [url, "https://brid.gy/publish/bluesky"],
            [url, "https://brid.gy/publish/mastodon"],
        ]),
    );
});

test("recovering a waiting delivery outside the feed skips a destination already sent", async (t) => {
    const { container, feed, run, posts } = await initialized(t, "url");
    const create = container.items.create;
    container.items.create = async (doc) => {
        if (doc.id === "notes-destination-bluesky") throw new Error("Cosmos unavailable");
        return create(doc);
    };
    await assert.rejects(run("publish"), /Cosmos unavailable/);
    assert.equal(posts.length, 1);
    container.items.create = create;
    feed.items = [note(-1)];

    assert.deepEqual((await run("dry-run")).actions, [
        { url: note(1).url, destination: "bluesky", outcome: "would-send" },
    ]);
    assert.deepEqual((await run("publish")).actions, [
        { url: note(1).url, destination: "bluesky", outcome: "sent", status: 201 },
    ]);
    assert.deepEqual(
        posts.map(({ body }) => body.get("target")),
        ["https://brid.gy/publish/mastodon", "https://brid.gy/publish/bluesky"],
    );
});

test("legacy and current photo receipts are untouched, new photos retain per-target results", async (t) => {
    const { container, fake, posts, run } = setup(t);
    const old = [
        { id: "p1", type: "photo", source: "chrismcleod.photos", webmentionSent: true },
        {
            id: "p2",
            type: "photo",
            source: "chrismcleod.photos",
            webmentionSent: { mastodon: false, bluesky: true },
        },
    ];
    for (const photo of old) await container.items.create(photo);
    const before = structuredClone(container.docs);
    await run("initialize");
    await run("publish");
    const fresh = {
        id: "p3",
        url: "https://chrismcleod.photos/p3/",
        date_published: note(1).date_published,
    };
    fake.feed = (url) => {
        assert.equal(url, photoFeed);
        return Response.json({ items: [...old, fresh] });
    };
    fake.send = (dest) => new Response(null, { status: dest === "mastodon" ? 200 : 400 });
    assert.deepEqual(await processPhotoFeed(container), [
        {
            type: "photo",
            id: fresh.id,
            source: "chrismcleod.photos",
            url: fresh.url,
            datePublished: fresh.date_published,
            webmentionSent: { mastodon: true, bluesky: false },
        },
    ]);
    assert.deepEqual(await processPhotoFeed(container), []);
    assert.equal(posts.length, 2);
    assert.ok(posts.every((p) => p.url === webmention && p.body.get("source") === fresh.url));
    for (const [id, doc] of before) assert.deepEqual(container.docs.get(id), doc);
});

test("authenticated HTTP webhook requires an explicit mode and reports pending work safely", async (t) => {
    const localFetch = globalThis.fetch;
    const { container, fake, feed, advance, logs, posts } = setup(t);
    const app = express();
    const oldSecret = process.env.SHARED_SECRET;
    process.env.SHARED_SECRET = "local-test-token";
    t.after(() => {
        if (oldSecret === undefined) delete process.env.SHARED_SECRET;
        else process.env.SHARED_SECRET = oldSecret;
    });
    app.use(express.json(), authenticate);
    app.use(
        "/notes",
        (req, _res, next) => {
            req.database = { container: () => container };
            next();
        },
        notesRouter,
    );
    const server = app.listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");
    const call = (body, token = "Bearer local-test-token") =>
        localFetch(`http://127.0.0.1:${server.address().port}/notes/webhook`, {
            method: "POST",
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json", Authorization: token },
        });
    assert.equal((await call({ mode: "initialize" }, "")).status, 401);
    assert.equal((await call({ mode: "initialize" }, "Bearer bad-token")).status, 401);
    for (const body of [{}, { mode: "invalid" }, { mode: "publish", dryRun: true }])
        assert.equal((await call(body)).status, 400);
    assert.equal((await call({ mode: "publish" })).status, 409);
    assert.equal(container.docs.size, 0);
    assert.equal((await call({ mode: "initialize" })).status, 200);
    advance(minute);
    feed.items.push(note(1));
    fake.send = (dest) =>
        new Response(null, {
            status: dest === "mastodon" ? 201 : 429,
            headers: { "Retry-After": "150" },
        });
    const response = await call({ mode: "publish" });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "150");
    assert.deepEqual(
        (await response.json()).actions.map((a) => a.outcome),
        ["sent", "failed"],
    );
    assert.equal((await call({ mode: "dry-run" })).status, 200);
    assert.equal(posts.length, 2);
    container.read = async () => {
        throw Object.assign(new Error("private-credential"), { code: 429, retryAfterInMs: 1200 });
    };
    const throttled = await call({ mode: "publish" });
    assert.equal(throttled.status, 503);
    assert.equal(throttled.headers.get("Retry-After"), "2");
    container.read = async () => {
        throw new Error("private-credential");
    };
    const error = await call({ mode: "publish" });
    assert.equal(error.status, 500);
    assert.doesNotMatch(
        (await error.text()) + logs.join(""),
        /private-credential|bad-token|local-test-token/,
    );
});

test("OpenAPI advertises the Bearer security scheme and all three modes", () => {
    const operation = swaggerSpec.paths["/notes/webhook"].post;
    assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
    assert.equal(swaggerSpec.components.securitySchemes.bearerAuth.scheme, "bearer");
    assert.deepEqual(
        operation.requestBody.content["application/json"].schema.properties.mode.enum,
        ["dry-run", "initialize", "publish"],
    );
});
