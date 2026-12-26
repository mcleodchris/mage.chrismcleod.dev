import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import test from "node:test";
import { fetchBookmarkTitle } from "../src/utils/bookmarkTitle.mjs";

const url = "https://example.org/article";
function page(content, { status = 200, type = "text/html", location } = {}) {
    const stream = Readable.from(Array.isArray(content) ? content : [Buffer.from(content)]);
    stream.statusCode = status;
    stream.headers = { "content-type": type, location };
    return stream;
}

function mockPages(t, ...pages) {
    const requests = [];
    for (const client of [http, https]) {
        t.mock.method(client, "get", (url, options, respond) => {
            requests.push({ url, options });
            const response = pages.shift();
            assert.ok(response, "unexpected HTTP request");
            respond(response);
            return response;
        });
    }
    return requests;
}

test("reads a streamed title before the body and falls back to social metadata", async (t) => {
    const html = Buffer.from(`<head><script>let title = "<title>Wrong</title>";</script>
        <meta property="og:title" content="Other">
        <TITLE>  Café\n   &amp; tea </TITLE></head>`);
    const split = html.indexOf("é") + 1;
    const first = page([html.subarray(0, split), html.subarray(split)]);
    mockPages(
        t,
        first,
        page(
            '<title> </title><meta name="twitter:title" content="Card"><meta property="og:title" content="Music &amp; art">',
        ),
        page('<meta name="twitter:title" content="Card">'),
        page("<body><svg><title>Icon</title></svg></body>"),
        page("<title>Not HTML</title>", { type: "text/plain" }),
        page(`${" ".repeat(256 * 1024)}<title>Too late</title>`),
    );
    for (const expected of ["Café & tea", "Music & art", "Card", "", "", ""]) {
        assert.equal(await fetchBookmarkTitle(url), expected);
    }
    assert.ok(first.destroyed);
});

test("validates all destinations before connecting and never follows a private redirect", async (t) => {
    const redirect = page("", { status: 302, location: "http://169.254.169.254/" });
    const requests = mockPages(t, redirect);
    for (const input of [
        null,
        {},
        "file:///a",
        "https://user:pass@example.org",
        "http://localhost",
        "http://127.1",
        "https://10.0.0.5",
        "http://100.64.1.2",
        "http://168.63.129.16",
        "http://[::1]",
        "http://[::ffff:127.0.0.1]",
        "http://[fe80::1]",
        "http://[fc00::1]",
        "https://example.org:8443/",
    ]) {
        assert.equal(await fetchBookmarkTitle(input), null);
    }
    assert.equal(requests.length, 0);
    assert.equal(await fetchBookmarkTitle(url), null);
    assert.equal(requests.length, 1);
    assert.ok(redirect.destroyed);
});

test("the socket resolver refuses private DNS answers and only returns approved addresses", async (t) => {
    const requests = mockPages(t, page("<title>Title</title>"));
    await fetchBookmarkTitle(url);
    const { lookup, agent } = requests[0].options;
    assert.equal(agent, false);
    const addresses = [
        { address: "1.1.1.1", family: 4 },
        { address: "2606:4700:4700::1111", family: 6 },
    ];
    t.mock.method(dns, "lookup", (_host, options, done) => {
        assert.equal(options.all, true);
        done(null, addresses);
    });
    const resolve = (all) =>
        new Promise((resolve, reject) => {
            lookup("example.org", { all }, (error, value) =>
                error ? reject(error) : resolve(value),
            );
        });
    assert.deepEqual(await resolve(true), addresses);
    assert.equal(await resolve(false), "1.1.1.1");
    addresses.push({ address: "192.168.0.1", family: 4 });
    await assert.rejects(resolve(true), /public/);
    await assert.rejects(resolve(false), /public/);
});

test("relative redirects share one deadline and stop after three hops", async (t) => {
    const hops = Array.from({ length: 4 }, () => page("", { status: 301, location: "/new" }));
    const requests = mockPages(t, ...hops);
    await assert.rejects(fetchBookmarkTitle(url), /redirects/);
    assert.equal(requests.length, 4);
    assert.equal(requests[1].url.href, "https://example.org/new");
    assert.ok(requests[0].options.signal instanceof AbortSignal);
    for (const request of requests)
        assert.equal(request.options.signal, requests[0].options.signal);
    assert.ok(hops.every((response) => response.destroyed));
});
