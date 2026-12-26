import assert from "node:assert/strict";
import { once } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import test from "node:test";
import express from "express";
import { validate as isUuid } from "uuid";
import { parse } from "yaml";
import { authenticate } from "../src/middleware/auth.mjs";
import createMicropubRouter from "../src/routes/micropub.mjs";
import log from "../src/utils/logger.mjs";

const date = "2026-12-22T14:03:25.100Z";
const link = "https://example.org/article?a=1&b=2#heading";
const bookmark = { "bookmark-of": link, name: "New Bookmark" };
const previous = {
    title: "Old Bookmark",
    date,
    url: "https://example.org/other",
    permalink: "https://chrismcleod.dev/bookmarks/old-bookmark/",
};

async function setup(t) {
    const env = {
        SHARED_SECRET: "test",
        GITHUB_TOKEN: "dummy",
        GITHUB_OWNER: "owner",
        MICROPUB_REPO: "site",
        BLOG_REPO: "",
        BLOG_BRANCH: "",
        SITE_BASE_URL: "",
    };
    const original = { ...process.env };
    Object.assign(process.env, env);
    t.after(() => {
        for (const key in env) {
            if (original[key] === undefined) delete process.env[key];
            else process.env[key] = original[key];
        }
    });

    const localFetch = globalThis.fetch;
    const archive = t.mock.method(globalThis, "fetch", () =>
        Response.json({ bookmarks: [previous] }),
    );
    const write = t.mock.fn(async () => ({}));
    const github = { rest: { repos: { createOrUpdateFileContents: write } } };
    for (const level of ["debug", "warn", "error"]) t.mock.method(log, level, () => {});
    const app = express();
    app.use("/micropub", authenticate, createMicropubRouter(github));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const send = (path, body, token = "test") =>
        localFetch(`http://127.0.0.1:${server.address().port}/micropub${path}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
    const post = (properties, token) => send("", { type: ["h-entry"], properties }, token);
    const suggest = (url, token) => send("/bookmark-title", { url }, token);
    return { post, suggest, archive, write };
}

test("title lookup requires auth, sends no token and never publishes", async (t) => {
    const { suggest, write, archive } = await setup(t);
    const get = t.mock.method(https, "get", (_url, _options, respond) => {
        const response = Readable.from(Buffer.from("<title>Reading &amp; Writing</title>"));
        response.headers = { "content-type": "text/html; charset=UTF-8" };
        response.statusCode = 200;
        respond(response);
        return response;
    });
    assert.equal((await suggest(link, "wrong")).status, 401);
    assert.equal((await suggest("javascript:alert(1)")).status, 400);
    assert.equal(get.mock.callCount(), 0);
    const response = await suggest(link);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { title: "Reading & Writing" });
    const [url, options] = get.mock.calls[0].arguments;
    assert.equal(url.href, link.split("#")[0]);
    assert.doesNotMatch(JSON.stringify(options.headers), /authorization|cookie|bearer/i);

    get.mock.mockImplementationOnce(() => {
        throw new Error("private request details");
    });
    const failure = await suggest(link);
    assert.equal(failure.status, 502);
    assert.doesNotMatch(await failure.text(), /private request details|example\.org/);
    assert.equal(archive.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
});

test("a Micropub bookmark uses the site's title slug, YAML fields and Markdown body", async (t) => {
    const { post, write, archive } = await setup(t);
    const title = "Don't Panic: HTTP/2 & C++";
    const content = "A **helpful** reference.\n\nSee the example.";
    const response = await post({
        name: [title],
        "bookmark-of": [link],
        published: [date],
        content: [content],
        category: ["Web Dev", "WEB DEV", "A/B", "yes"],
    });
    const url = "https://chrismcleod.dev/bookmarks/dont-panic-http-2-and-c/";
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("Location"), url);
    assert.deepEqual(await response.json(), { url });
    assert.equal(archive.mock.callCount(), 1);
    const [index, options] = archive.mock.calls[0].arguments;
    assert.equal(index, "https://chrismcleod.dev/bookmarks/data.json");
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, "error");

    const [file] = write.mock.calls[0].arguments;
    assert.equal(file.owner, "owner");
    assert.equal(file.repo, "site");
    assert.equal(file.branch, "develop");
    assert.equal(file.path, "src/bookmarks/2026-12-22-dont-panic-http-2-and-c.md");
    assert.equal(file.sha, undefined);
    const markdown = Buffer.from(file.content, "base64").toString();
    const [yaml, body] = markdown.slice(4).split("\n---\n\n");
    const { id, ...fields } = parse(yaml, { version: "1.1" });
    assert.ok(isUuid(id));
    assert.deepEqual(fields, { date, title, bookmarkOf: link, tags: ["web-dev", "a-b", "yes"] });
    assert.equal(body.trimEnd(), content);
});

test("just a title and URL create a dated bookmark while the index is unavailable", async (t) => {
    const { post, write, archive } = await setup(t);
    archive.mock.mockImplementation(() => new Response(null, { status: 503 }));
    const start = Date.now();
    const response = await post({ ...bookmark, name: "2026-01-01" });
    assert.equal(response.status, 202);
    const [file] = write.mock.calls[0].arguments;
    const markdown = Buffer.from(file.content, "base64").toString();
    const [yaml, body] = markdown.slice(4).split("\n---\n\n");
    const { id, date, ...fields } = parse(yaml, { version: "1.1" });
    assert.ok(isUuid(id));
    assert.ok(start <= Date.parse(date) && Date.parse(date) <= Date.now());
    assert.deepEqual(fields, { title: "2026-01-01", bookmarkOf: link });
    assert.equal(body, "");
    assert.equal(file.path, `src/bookmarks/${date.slice(0, 10)}-2026-01-01.md`);
});

test("invalid or unauthorized bookmarks cannot cause any external requests", async (t) => {
    const { post, archive, write } = await setup(t);
    assert.equal((await post(bookmark, "wrong")).status, 401);
    for (const invalid of [
        { "bookmark-of": [] },
        { "bookmark-of": [link, "https://example.org/second"] },
        { "bookmark-of": "example.org" },
        { "bookmark-of": "javascript:alert(1)" },
        { "bookmark-of": "https://user:pass@example.org/" },
        { name: undefined },
        { name: " " },
        { name: "///" },
        { name: "0" },
        { name: "1" },
        { name: "x".repeat(256) },
        { published: "2026-02-30T12:00:00Z" },
        { published: "" },
        { published: null },
        { category: ["valid", {}] },
        { category: ["Graph"] },
        { category: ["x".repeat(256)] },
        { content: { html: "<p>hello</p>" } },
    ]) {
        assert.equal(
            (await post({ ...bookmark, ...invalid })).status,
            400,
            JSON.stringify(invalid),
        );
    }
    assert.equal(archive.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
});

test("both published and newly committed bookmark permalinks are reserved across dates", async (t) => {
    const { post, write } = await setup(t);
    assert.equal((await post({ ...bookmark, name: "Old/Bookmark" })).status, 409);
    assert.equal((await post({ ...bookmark, published: date })).status, 202);
    const retry = { ...bookmark, name: "New/Bookmark", published: "2026-12-23T00:00:00Z" };
    assert.equal((await post(retry)).status, 409);
    assert.equal(write.mock.callCount(), 1);
});

test("preview checks only its own bookmark permalinks before writing", async (t) => {
    const { post, write, archive } = await setup(t);
    const base = "https://preview.example.org";
    process.env.BLOG_BRANCH = "preview";
    process.env.SITE_BASE_URL = base;
    archive.mock.mockImplementation(() =>
        Response.json({
            bookmarks: [previous, { permalink: `${base}/bookmarks/preview-only/` }],
        }),
    );

    assert.equal((await post({ ...bookmark, name: "Preview Only" })).status, 409);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(archive.mock.calls[0].arguments[0], `${base}/bookmarks/data.json`);

    const response = await post({ ...bookmark, name: previous.title });
    const url = `${base}/bookmarks/old-bookmark/`;
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("Location"), url);
    assert.deepEqual(await response.json(), { url });
    assert.equal(write.mock.callCount(), 1);
    assert.equal(write.mock.calls[0].arguments[0].branch, "preview");
});

test("bookmark lookup and publishing share the configured base path", async (t) => {
    const { post, archive } = await setup(t);
    process.env.SITE_BASE_URL = "https://example.org/site/";
    archive.mock.mockImplementation(() =>
        Response.json({ bookmarks: [{ permalink: "/site/bookmarks/old-bookmark/" }] }),
    );
    assert.equal((await post({ ...bookmark, name: previous.title })).status, 409);
    assert.equal(
        archive.mock.calls[0].arguments[0],
        "https://example.org/site/bookmarks/data.json",
    );
    const response = await post(bookmark);
    const url = "https://example.org/site/bookmarks/new-bookmark/";
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("Location"), url);
    assert.deepEqual(await response.json(), { url });
});

test("a failed GitHub write releases the bookmark for retry on the configured blog branch", async (t) => {
    const { post, write } = await setup(t);
    process.env.BLOG_REPO = "blog";
    process.env.BLOG_BRANCH = "preview";
    process.env.SITE_BASE_URL = "https://preview.example.org/";
    write.mock.mockImplementationOnce(async () => {
        throw new Error("upstream error");
    });
    assert.equal((await post(bookmark)).status, 502);
    write.mock.mockImplementationOnce(async () => {
        throw Object.assign(new Error('missing "sha"'), { status: 422 });
    });
    assert.equal((await post(bookmark)).status, 409);
    const response = await post(bookmark);
    assert.equal(response.status, 202);
    assert.equal(
        response.headers.get("Location"),
        "https://preview.example.org/bookmarks/new-bookmark/",
    );
    const [file] = write.mock.calls[2].arguments;
    assert.equal(file.repo, "blog");
    assert.equal(file.branch, "preview");
});

test("Micropub notes keep their existing paths without consulting the bookmark index", async (t) => {
    const { post, write, archive } = await setup(t);
    const response = await post({ content: "A quick note.", published: date });
    assert.equal(response.status, 202);
    assert.match(response.headers.get("Location"), /^https:\/\/chrismcleod\.dev\/notes\/\d{12}\/$/);
    assert.match(write.mock.calls[0].arguments[0].path, /^src\/notes\/2026-12-22-[a-z0-9]{5}\.md$/);
    const undated = await post({ content: "Another note.", published: "" });
    assert.match(undated.headers.get("Location"), /^https:\/\/chrismcleod\.dev\/notes\/\d{12}\/$/);
    assert.equal(archive.mock.callCount(), 0);
});

test("Micropub notes and likes preserve the configured base path in both URLs", async (t) => {
    const { post, archive } = await setup(t);
    process.env.SITE_BASE_URL = "https://example.org/site";
    const published = new Date(2026, 11, 22, 14, 3).toISOString();
    for (const [type, properties] of [
        ["notes", { content: "A quick note." }],
        ["likes", { "like-of": link }],
    ]) {
        const response = await post({ ...properties, published });
        const url = `https://example.org/site/${type}/202612221403/`;
        assert.equal(response.status, 202);
        assert.equal(response.headers.get("Location"), url);
        assert.deepEqual(await response.json(), { url });
    }
    assert.equal(archive.mock.callCount(), 0);
});
