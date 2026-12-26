import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { inspect } from "node:util";
import express from "express";
import { authenticate } from "../src/middleware/auth.mjs";
import createBuildsRouter from "../src/routes/builds.mjs";
import log from "../src/utils/logger.mjs";
import swaggerSpec from "../src/utils/swaggerSpec.mjs";

async function setup(t, runs, overrides = {}) {
    const env = {
        SHARED_SECRET: "test",
        GITHUB_TOKEN: "dummy",
        GITHUB_OWNER: "owner",
        MICROPUB_REPO: "site",
        BLOG_REPO: "",
        BLOG_BRANCH: "",
        GITHUB_REPO: "photos",
        ...overrides,
    };
    const original = { ...process.env };
    Object.assign(process.env, env);
    t.after(() => {
        for (const key in env) {
            if (original[key] === undefined) delete process.env[key];
            else process.env[key] = original[key];
        }
    });

    const logs = [];
    for (const level of ["warn", "error"]) {
        t.mock.method(log, level, (...args) => logs.push(args));
    }
    const listWorkflowRuns = t.mock.fn(async ({ repo }) => ({
        data: { workflow_runs: await runs(repo) },
    }));
    const publicList = t.mock.fn(async () => ({
        data: { workflow_runs: [run(1, "completed", "success")] },
    }));
    const client = (listWorkflowRuns) => ({ rest: { actions: { listWorkflowRuns } } });
    const app = express();
    app.use(authenticate);
    app.use(createBuildsRouter(client(listWorkflowRuns), client(publicList)));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}/builds`;
    const get = (query = "") => fetch(url + query, { headers: { Authorization: "Bearer test" } });
    return {
        url,
        get,
        server,
        logs,
        publicCalls: publicList.mock,
        calls: () => listWorkflowRuns.mock.calls.map((c) => c.arguments[0]),
    };
}

const date = "2026-12-25T15:55:00Z";
const run = (number, status, conclusion = null, updated = date) => ({
    id: 1000 + number,
    run_number: number,
    status,
    conclusion,
    updated_at: updated,
    head_commit: { message: "private post" },
});

test("only authenticated callers can read the two configured deployment workflows", async (t) => {
    const { url, get, calls } = await setup(t, () => []);
    assert.equal((await fetch(url)).status, 401);
    assert.equal(calls().length, 0);
    assert.deepEqual(swaggerSpec.paths["/builds"].get.security, [{ bearerAuth: [] }]);

    const response = await get("?repo=other&owner=other&branch=other&workflow_id=other");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const empty = { current: null, latest: null };
    const { blog, photos } = await response.json();
    assert.deepEqual([blog, photos], [empty, empty]);
    assert.deepEqual(
        calls()
            .map(({ owner, repo, branch, workflow_id }) => [owner, repo, branch, workflow_id])
            .sort(),
        [
            ["owner", "photos", "main", "deploy-to-bunny.yml"],
            ["owner", "site", "develop", "deploy-to-bunny.yml"],
        ],
    );
});

test("running builds take priority and completed reruns are ordered by update time", async (t) => {
    const { get, calls } = await setup(
        t,
        (repo) =>
            repo === "blog"
                ? [
                      run(4, "queued"),
                      run(3, "in_progress"),
                      run(2, "completed", "success", "2026-12-24T10:00:00Z"),
                      run(1, "completed", "failure"),
                  ]
                : [run(5, "queued")],
        { BLOG_REPO: "blog", BLOG_BRANCH: "prod" },
    );
    const { blog, photos } = await (await get()).json();
    assert.equal(calls().find((call) => call.repo === "blog").branch, "prod");
    assert.deepEqual(blog, {
        current: {
            number: 3,
            status: "in_progress",
            url: "https://github.com/owner/blog/actions/runs/1003",
            updatedAt: date,
        },
        latest: {
            number: 1,
            status: "failure",
            url: "https://github.com/owner/blog/actions/runs/1001",
            updatedAt: date,
        },
    });
    assert.equal(photos.current.status, "queued");
    assert.equal(photos.latest, null);
});

test("GitHub errors are isolated per site and omit sensitive details", async (t) => {
    const { get, logs } = await setup(t, (repo) => {
        if (repo === "photos") throw Object.assign(new Error("private response"), { status: 403 });
        return [run(4, "completed", "success")];
    });
    const result = await (await get()).json();
    assert.equal(result.photos, null);
    assert.equal(result.blog.latest.status, "success");
    assert.doesNotMatch(inspect([result, logs], { depth: null }), /private|dummy/);
});

test("a missing GitHub owner prevents upstream requests", async (t) => {
    const { get, calls, publicCalls } = await setup(t, () => [], { GITHUB_OWNER: "" });
    const { blog, photos } = await (await get()).json();
    assert.deepEqual([blog, photos], [null, null]);
    assert.equal(calls().length, 0);
    assert.equal(publicCalls.callCount(), 0);
});

for (const token of ["", "invalid"]) {
    test(`public results are cached for 150 seconds when the token is ${token || "missing"}`, async (t) => {
        let now = Date.now();
        t.mock.method(Date, "now", () => now);
        const rejected = () => {
            throw Object.assign(new Error("Bad credentials"), { status: 401 });
        };
        const { get, calls, publicCalls } = await setup(t, rejected, { GITHUB_TOKEN: token });
        const { blog, photos, refreshAfterSeconds } = await (await get()).json();
        assert.equal(refreshAfterSeconds, 150);
        assert.equal(blog.latest.status, "success");
        assert.equal(photos.latest.status, "success");
        now += 149_000;
        await get();
        assert.equal(publicCalls.callCount(), 2);
        now += 2_000;
        await get();
        assert.equal(publicCalls.callCount(), 4);
        assert.equal(calls().length, token ? 2 : 0);
    });
}

test("a rate limit delays checks until GitHub allows retrying", async (t) => {
    let now = Date.parse(date);
    t.mock.method(Date, "now", () => now);
    const { get, calls, publicCalls } = await setup(t, () => {
        const headers = {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(now / 1000 + 240),
            "retry-after": "120",
        };
        throw Object.assign(new Error(), { status: 429, response: { headers } });
    });
    assert.equal((await (await get()).json()).refreshAfterSeconds, 240);
    now += 180_000;
    assert.equal((await (await get()).json()).refreshAfterSeconds, 60);
    assert.equal(calls().length, 2);
    assert.equal(publicCalls.callCount(), 0);
});

test("concurrent requests share the same lookup and refresh after ten seconds", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const pending = Promise.withResolvers();
    const { get, server, calls } = await setup(t, () => pending.promise);
    const first = get();
    await once(server, "request");
    const second = get();
    await once(server, "request");
    pending.resolve([]);
    await Promise.all([first, second]);
    now += 9_000;
    await get();
    assert.equal(calls().length, 2);
    now += 2_000;
    await get();
    assert.equal(calls().length, 4);
});
