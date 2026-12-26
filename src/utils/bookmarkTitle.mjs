import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Parser } from "htmlparser2";
import { parseBookmarkUrl } from "./bookmarkUrl.mjs";

const maxBytes = 256 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);

// Exclude IANA special-use networks, multicast, and the Azure platform address.
// Only consider IPv6 global unicast, excluding transition and documentation ranges.
const excluded = new BlockList();
for (const subnet of [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.88.99.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/3",
    "2001::/23",
    "2001:db8::/32",
    "2002::/16",
    "3fff::/20",
]) {
    const [address, prefix] = subnet.split("/");
    excluded.addSubnet(address, Number(prefix), isIP(address) === 6 ? "ipv6" : "ipv4");
}
excluded.addAddress("168.63.129.16");
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

function publicAddress(address) {
    if (isIP(address) === 4) return !excluded.check(address);
    return (
        isIP(address) === 6 && globalIPv6.check(address, "ipv6") && !excluded.check(address, "ipv6")
    );
}

// Validate inside the socket's resolver so a second DNS lookup cannot change the destination.
function publicLookup(host, options, done) {
    dns.lookup(host, { ...options, all: true }, (error, records) => {
        if (error) return done(error);
        if (!records.length || records.some(({ address }) => !publicAddress(address))) {
            return done(new Error("Not a public destination"));
        }
        if (options.all) return done(null, records);
        done(null, records[0].address, records[0].family);
    });
}

function pageUrl(address) {
    const url = parseBookmarkUrl(address);
    if (!url || url.port || url.href.length > 8192) return null;
    // Node bypasses lookup for IP literals, including bracketed IPv6 addresses.
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (isIP(host) && !publicAddress(host)) return null;
    if (
        !isIP(host) &&
        (!host.includes(".") || /(^|\.)(localhost|local|internal|home\.arpa)$/.test(host))
    )
        return null;
    url.hash = "";
    return url;
}

function requestPage(url, signal) {
    const client = url.protocol === "https:" ? https : http;
    const options = {
        agent: false,
        lookup: publicLookup,
        signal,
        headers: {
            Accept: "text/html, application/xhtml+xml",
            "Accept-Encoding": "identity",
            "User-Agent": "Mage/1.0 (bookmark title lookup)",
        },
    };
    return new Promise((resolve, reject) => {
        client.get(url, options, resolve).once("error", reject);
    });
}

function clean(text) {
    return text
        .replace(/[\s\p{Cc}]+/gu, " ")
        .trim()
        .slice(0, 512);
}

async function readTitle(response) {
    const type = response.headers["content-type"] ?? "";
    if (!/^(text\/html|application\/xhtml\+xml)\s*(;|$)/i.test(type)) return "";
    const encoding = response.headers["content-encoding"];
    if (encoding && encoding !== "identity") return "";
    const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(type)?.[1];
    const decoder = new TextDecoder(charset);

    let title = "";
    let openGraph = "";
    let twitter = "";
    let inTitle = false;
    let finished = false;
    function finish() {
        finished = true;
        parser.pause();
    }
    const parser = new Parser({
        onopentag(tag, attrs) {
            if (tag === "body" || tag === "svg") return finish();
            if (tag === "title") inTitle = true;
            if (tag === "meta" && attrs.content) {
                const key = (attrs.property || attrs.name)?.toLowerCase();
                if (key === "og:title") openGraph ||= clean(attrs.content);
                if (key === "twitter:title") twitter ||= clean(attrs.content);
            }
        },
        ontext(text) {
            if (inTitle) title += text;
        },
        onclosetag(tag) {
            if (tag === "head") return finish();
            if (tag === "title") {
                inTitle = false;
                title = clean(title);
                if (title) finish();
            }
        },
    });

    let remaining = maxBytes;
    for await (const chunk of response) {
        parser.write(decoder.decode(chunk.subarray(0, remaining), { stream: true }));
        remaining -= chunk.length;
        if (finished || remaining <= 0) break;
    }
    if (!finished && remaining > 0) parser.end(decoder.decode());
    return (!inTitle && title) || openGraph || twitter;
}

/** Follow a bounded chain of public web pages. Only the title leaves this helper. */
export async function fetchBookmarkTitle(address) {
    const signal = AbortSignal.timeout(6000);
    for (let hop = 0; hop <= 3; hop++) {
        const url = pageUrl(address);
        if (!url) return null;
        const response = await requestPage(url, signal);
        try {
            if (redirects.has(response.statusCode) && response.headers.location) {
                address = new URL(response.headers.location, url).href;
                continue;
            }
            if (response.statusCode !== 200) throw new Error("Page unavailable");
            return await readTitle(response);
        } finally {
            response.destroy();
        }
    }
    throw new Error("Too many redirects");
}
