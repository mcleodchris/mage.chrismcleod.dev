import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { parse } from "yaml";
import { authenticate } from "../src/middleware/auth.mjs";
import createPublishRouter from "../src/routes/publish.mjs";
import log from "../src/utils/logger.mjs";
import swaggerSpec from "../src/utils/swaggerSpec.mjs";

const id = "8b597862-e8de-4601-ab6b-c272c0e3fb32";
const date = "2026-12-22T14:03:25.100Z";
const previous = { title: "Old Post", url: "https://chrismcleod.dev/blog/old-post/", date };
const blog = (fields = {}, content = "Markdown") => ({
    type: "blog",
    data: { frontmatter: { title: "New Post", date, ...fields }, content },
});

async function setup(t, readArchive = () => Response.json({ posts: [previous] })) {
    const env = {
        SHARED_SECRET: "test",
        GITHUB_TOKEN: "dummy",
        GITHUB_OWNER: "owner",
        MICROPUB_REPO: "site",
        BLOG_REPO: "",
        BLOG_BRANCH: "",
        BLOG_CONTENT_PATH: "",
        GITHUB_REPO: "photos",
        PHOTO_CONTENT_PATH: "",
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
    const archive = t.mock.method(globalThis, "fetch", readArchive);
    const github = { request: t.mock.fn(async () => ({})) };
    t.mock.method(log, "warn", () => {});
    t.mock.method(log, "error", () => {});
    const app = express();
    app.use(authenticate);
    app.use(createPublishRouter(github));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
    const post = (value) =>
        localFetch(`${base}/publish`, {
            method: "POST",
            headers,
            body: JSON.stringify(value),
        });
    const list = () => localFetch(`${base}/posts`, { headers });
    return { post, list, archive, github, base, localFetch };
}

test("both routes require authentication before reading or writing", async (t) => {
    const { base, localFetch, archive, github } = await setup(t);
    assert.equal((await localFetch(`${base}/posts`)).status, 401);
    assert.equal((await localFetch(`${base}/publish`, { method: "POST" })).status, 401);
    assert.equal(archive.mock.callCount(), 0);
    assert.equal(github.request.mock.callCount(), 0);
    assert.deepEqual(swaggerSpec.paths["/posts"].get.security, [{ bearerAuth: [] }]);
    assert.deepEqual(swaggerSpec.paths["/publish"].post.security, [{ bearerAuth: [] }]);
});

test("link search returns and caches only public blog metadata", async (t) => {
    const { list, archive } = await setup(t, () =>
        Response.json({
            posts: [
                { ...previous, summary: "private to the archive", tags: ["tag"] },
                { ...previous, url: "https://other.test/blog/other/" },
                { ...previous, url: "/notes/test/" },
                { ...previous, url: "javascript:alert(1)" },
            ],
        }),
    );
    assert.deepEqual(await (await list()).json(), { posts: [previous] });
    assert.deepEqual(await (await list()).json(), { posts: [previous] });
    assert.equal(archive.mock.callCount(), 1);
    const [url, options] = archive.mock.calls[0].arguments;
    assert.equal(url, "https://chrismcleod.dev/archive/posts.json");
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, "error");
});

test("the older archive includes all pages and decodes title entities", async (t) => {
    const { list, archive } = await setup(t, (url) => {
        if (url.endsWith(".json")) return new Response(null, { status: 404 });
        const first = url.endsWith("/page-0/");
        return new Response(`
            <li class="h-entry">
              <h2><a href="/blog/${first ? "a" : "b"}/" class="u-url p-name">Rock &amp; Roll</a></h2>
              <time datetime="${date}" class="dt-published">22 Dec 2026</time>
            </li>
            ${first ? '<a href="/blog/page-1/" rel="next">Next</a>' : ""}
        `);
    });
    const { posts } = await (await list()).json();
    assert.deepEqual(
        posts.map((item) => item.url),
        ["https://chrismcleod.dev/blog/a/", "https://chrismcleod.dev/blog/b/"],
    );
    assert.equal(posts[0].title, "Rock & Roll");
    assert.equal(archive.mock.callCount(), 3);
});

test("long Markdown and YAML metadata use the site's file, URL and tag conventions", async (t) => {
    const { post, github } = await setup(t);
    const content = "## Writing\n\nA **long** paragraph.\n\n".repeat(5000);
    const title = "Don't Panic: HTTP/2 & C++";
    const description = 'Brief: "quoted" # title';
    const response = await post(
        blog(
            {
                id,
                title,
                description,
                tags: ["hello world", "HELLO WORLD", "A/B", "2026-01-01", "yes"],
                permalink: "/wrong/",
            },
            content,
        ),
    );
    assert.equal(response.status, 201);
    assert.equal(
        (await response.json()).url,
        "https://chrismcleod.dev/blog/dont-panic-http-2-and-c/",
    );
    const [method, file] = github.request.mock.calls[0].arguments;
    assert.equal(method, "PUT /repos/{owner}/{repo}/contents/{path}");
    assert.equal(file.path, "src/posts/2026-12-22-dont-panic-http-2-and-c.md");
    assert.equal(file.owner, "owner");
    assert.equal(file.repo, "site");
    assert.equal(file.branch, "develop");
    assert.equal(file.sha, undefined);
    const markdown = Buffer.from(file.content, "base64").toString();
    const [frontmatter, body] = markdown.slice(4).split("\n---\n\n");
    assert.deepEqual(parse(frontmatter, { version: "1.1" }), {
        id,
        title,
        description,
        tags: ["hello-world", "a-b", "2026-01-01", "yes"],
        date,
    });
    assert.equal(body, content);
});

test("no drafts, malformed posts or duplicate URLs can cause a commit", async (t) => {
    const { post, github, archive } = await setup(t);
    for (const payload of [
        { ...blog(), draft: true },
        blog({ status: "draft" }),
        blog({ title: "///" }),
        blog({ tags: ["test", {}] }),
        blog({ id: "invalid" }),
        blog({ date: "2026-02-30T12:00:00Z" }),
        blog({}, " "),
        { type: "draft" },
    ]) {
        assert.equal((await post(payload)).status, 400);
    }
    assert.equal(archive.mock.callCount(), 0);
    assert.equal((await post(blog({ title: "Old/Post" }))).status, 409);
    assert.equal(github.request.mock.callCount(), 0);
});

test("the same permalink on two UTC dates creates only one GitHub file", async (t) => {
    const live = [previous];
    const { post, github, archive } = await setup(t, () => Response.json({ posts: live }));
    const first = await post(blog());
    assert.equal(first.status, 201);
    live.push({ title: "New Post", date, url: (await first.json()).url });

    const second = await post(blog({ date: "2026-12-23T00:00:00Z" }));
    assert.equal(second.status, 409);
    assert.equal(archive.mock.callCount(), 1);
    assert.equal(github.request.mock.callCount(), 1);
});

test("a concurrent publish cannot claim a URL while the first GitHub write is pending", async (t) => {
    const { post, list, github } = await setup(t);
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    github.request.mock.mockImplementationOnce(() => {
        started.resolve();
        return finish.promise;
    });
    const first = post(blog());
    await started.promise;
    try {
        const duplicate = await post(blog({ title: "New/Post", date: "2026-12-23T00:00:00Z" }));
        assert.equal(duplicate.status, 409);
        assert.equal(github.request.mock.callCount(), 1);
        assert.deepEqual((await (await list()).json()).posts, [previous]);
    } finally {
        finish.resolve();
    }
    assert.equal((await first).status, 201);
});

test("a committed URL stays reserved across stale refreshes until the archive takes over", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const live = [previous];
    const { post, list, github, archive } = await setup(t, () => Response.json({ posts: live }));
    const first = await post(blog());
    assert.equal(first.status, 201);
    const published = { title: "New Post", date, url: (await first.json()).url };
    const retry = blog({ date: "2026-12-23T00:00:00Z" });
    now += 5 * 60_000;
    assert.equal((await post(retry)).status, 409);
    assert.deepEqual((await (await list()).json()).posts, [previous]);

    live.push(published);
    now += 5 * 60_000;
    assert.deepEqual((await (await list()).json()).posts, live);
    assert.equal((await post(retry)).status, 409);
    assert.equal(archive.mock.callCount(), 3);
    assert.equal(github.request.mock.callCount(), 1);

    // A later removal from the public archive must free the URL.
    live.pop();
    now += 5 * 60_000;
    assert.equal((await post(retry)).status, 201);
});

test("a failed archive refresh preserves known URLs and allows an unrelated post", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { post, github, archive } = await setup(t);
    assert.equal((await post(blog())).status, 201);
    now += 5 * 60_000;
    archive.mock.mockImplementation(() => new Response(null, { status: 503 }));
    assert.equal((await post(blog({ title: previous.title }))).status, 409);
    assert.equal((await post(blog({ date: "2026-12-23T00:00:00Z" }))).status, 409);
    assert.equal((await post(blog({ title: "Another post" }))).status, 201);
    assert.equal(github.request.mock.callCount(), 2);
});

for (const directory of ["src/blog", "src/blog/"]) {
    test(`legacy BLOG_CONTENT_PATH=${directory} writes to src/posts and keeps the /blog/ URL`, async (t) => {
        const { post, github } = await setup(t);
        process.env.BLOG_CONTENT_PATH = directory;
        const response = await post(blog());
        assert.equal(response.status, 201);
        assert.equal((await response.json()).url, "https://chrismcleod.dev/blog/new-post/");
        assert.equal(github.request.mock.callCount(), 1);
        const file = github.request.mock.calls[0].arguments[1];
        assert.equal(file.path, "src/posts/2026-12-22-new-post.md");
    });
}

test("photos keep their own destination and blog publishing never falls back to it", async (t) => {
    const { post, github, archive } = await setup(t);
    delete process.env.MICROPUB_REPO;
    assert.equal((await post(blog())).status, 503);
    process.env.BLOG_REPO = "blog";
    process.env.BLOG_BRANCH = "test";
    process.env.BLOG_CONTENT_PATH = "posts/";
    const photo = {
        type: "photo",
        data: { frontmatter: { id, image: "https://example.org/test.jpg" }, content: "" },
    };
    assert.equal((await post(photo)).status, 201);
    const upload = github.request.mock.calls[0].arguments[1];
    assert.equal(upload.repo, "photos");
    assert.equal(upload.path, `src/posts/${id}.md`);
    assert.equal(upload.branch, undefined);
    assert.equal(archive.mock.callCount(), 0);
    assert.equal((await post(blog())).status, 201);
    const file = github.request.mock.calls[1].arguments[1];
    assert.equal(file.repo, "blog");
    assert.equal(file.branch, "test");
    assert.equal(file.path, "posts/2026-12-22-new-post.md");
});

test("archive failures can be retried, and do not block publishing", async (t) => {
    const { post, list, github, archive } = await setup(
        t,
        () => new Response(null, { status: 503 }),
    );
    assert.equal((await list()).status, 502);
    assert.equal((await post(blog())).status, 201);
    assert.equal(archive.mock.callCount(), 2);
    github.request.mock.mockImplementationOnce(async () => {
        throw Object.assign(new Error('missing "sha"'), { status: 422 });
    });
    const retry = blog({ title: "Retry this post" });
    assert.equal((await post(retry)).status, 409);
    github.request.mock.mockImplementationOnce(async () => {
        throw new Error("secret");
    });
    const failure = await post(retry);
    assert.equal(failure.status, 502);
    assert.doesNotMatch(await failure.text(), /secret/);
    assert.doesNotMatch(
        JSON.stringify(log.error.mock.calls.map((call) => call.arguments)),
        /secret/,
    );
    assert.equal((await post(retry)).status, 201);
    assert.equal(github.request.mock.callCount(), 4);
});
