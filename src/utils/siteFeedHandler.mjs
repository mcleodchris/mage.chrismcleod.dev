import { createHash } from "node:crypto";
import {
    destinations,
    retryAfterSeconds,
    sendWebmention,
    validatedSyndicationUrl,
} from "./bridgy.mjs";
import log from "./logger.mjs";
import { siteOrigin } from "./postArchive.mjs";
import { slug } from "./templates.mjs";
import { validDate } from "./validDate.mjs";

const source = "chrismcleod.dev";
const common = { source, partitionKey: source, ttl: -1 };
const notes = {
    name: "notes",
    type: "note",
    feedUrl: `${siteOrigin}/follow/notes/feed.json`,
    destinations,
    validUrl: validNoteUrl,
    deliveryId: (url, destination) => `note-${permalinkMinute(url)}-${destination}`,
};
const blog = {
    name: "blog",
    type: "post",
    feedUrl: `${siteOrigin}/follow/blog/feed.json`,
    destinations: ["mastodon"],
    validUrl: validPostUrl,
    // Keep long and percent-encoded slugs out of Cosmos item IDs.
    deliveryId: (url, destination) =>
        `post-${createHash("sha256").update(url).digest("hex")}-${destination}`,
};
const sendTimeoutMs = 20_000;
const leaseMs = 90_000;

export class SiteFeedError extends Error {
    constructor(status, message, retryAfter) {
        super(message);
        this.status = status;
        this.retryAfter = retryAfter;
    }
}

function validNoteUrl(url) {
    // Match the site's canonical UTC minute permalink before any URL normalisation.
    const permalink = /^https:\/\/chrismcleod\.dev\/notes\/(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)\/$/;
    const match = typeof url === "string" && permalink.exec(url);
    if (!match) return false;
    const [, year, month, day, hour, minute] = match;
    return validDate(`${year}-${month}-${day}T${hour}:${minute}:00Z`);
}

function validPostUrl(url) {
    const match =
        typeof url === "string" && /^https:\/\/chrismcleod\.dev\/blog\/([^/]+)\/$/.exec(url);
    if (!match) return false;
    try {
        const name = decodeURIComponent(match[1]);
        // Round-trip the site's slug rule, including encoded emoji. Reject aliases and subpaths.
        return (
            !/\p{Cc}/u.test(name) &&
            !/^page-\d+$/.test(name) &&
            new URL(`/blog/${slug(name)}/`, siteOrigin).href === url
        );
    } catch {
        return false;
    }
}

async function fetchEntries({ feedUrl, name, type, validUrl }) {
    let feed;
    try {
        const response = await fetch(feedUrl, {
            signal: AbortSignal.timeout(15_000),
            redirect: "error",
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new SiteFeedError(
                response.status === 429 ? 503 : 502,
                `${name} feed returned HTTP ${response.status}`,
                retryAfterSeconds(response) || 60,
            );
        }
        feed = await response.json();
    } catch (error) {
        if (error instanceof SiteFeedError) throw error;
        throw new SiteFeedError(502, `Could not fetch or decode the ${name} feed`, 60);
    }

    // Validate the entire snapshot before any writes, especially during initialisation.
    if (
        !["https://jsonfeed.org/version/1.1", "https://jsonfeed.org/version/1"].includes(
            feed?.version,
        ) ||
        (feed.feed_url !== undefined && feed.feed_url !== feedUrl) ||
        !Array.isArray(feed.items) ||
        !feed.items.length
    ) {
        throw new SiteFeedError(502, `Invalid or empty ${name} feed`);
    }
    const entries = new Map();
    for (const [index, item] of feed.items.entries()) {
        if (
            typeof item?.id !== "string" ||
            !item.id.trim() ||
            !validUrl(item.url) ||
            !validDate(item.date_published)
        ) {
            throw new SiteFeedError(502, `Invalid ${type} at feed index ${index}`);
        }
        entries.set(item.url, { url: item.url, datePublished: item.date_published });
    }
    return [...entries.values()];
}

function permalinkMinute(url) {
    return url.split("/").at(-2);
}

/** Read confirmed copies, including notes that have rotated out of the feed. */
export async function listNoteSyndications(container) {
    const { resources } = await container.items
        .query({
            query: `SELECT c.url, c.destination, c.syndicationUrl FROM c
            WHERE c.type = "note" AND c.source = @source AND c.state = "sent"
            AND IS_STRING(c.syndicationUrl)`,
            parameters: [{ name: "@source", value: source }],
        })
        .fetchAll();

    const copies = new Map();
    for (const { url, destination, syndicationUrl } of resources) {
        if (!validNoteUrl(url) || !validatedSyndicationUrl(destination, syndicationUrl)) continue;
        copies.set(notes.deliveryId(url, destination), { url, destination, syndicationUrl });
    }
    return [...copies.values()];
}

function waitingDelivery(feed, { url, datePublished }, destination) {
    return {
        id: feed.deliveryId(url, destination),
        ...common,
        type: feed.type,
        url,
        datePublished,
        destination,
        state: "waiting",
        retryAt: 0,
        attempts: 0,
    };
}

async function planDeliveries(container, key, baseline, feed, entries) {
    const cutoff = Date.parse(baseline.initializedAt);
    const firstMinute = new Date(cutoff).toISOString().replace(/\D/g, "").slice(0, 12);
    const historical = new Set(baseline.urls);
    const eligible = ({ url, datePublished }) => {
        // Notes also encode the original publication minute in their permalink.
        const published = Date.parse(datePublished);
        return (
            !historical.has(url) &&
            (feed !== notes || permalinkMinute(url) >= firstMinute) &&
            published > cutoff &&
            published <= Date.now()
        );
    };
    const fresh = entries.filter(eligible);
    const jobs = new Map();
    for (const entry of fresh) {
        for (const destination of feed.destinations) {
            const job = waitingDelivery(feed, entry, destination);
            jobs.set(job.id, job);
        }
    }
    const { resources } = await container.items
        .query({
            query: `SELECT * FROM c WHERE c.type = @type AND c.source = @source
            AND (c.state != "sent" OR ARRAY_CONTAINS(@urls, c.url))`,
            parameters: [
                { name: "@type", value: feed.type },
                { name: "@source", value: source },
                { name: "@urls", value: fresh.map((entry) => entry.url) },
            ],
        })
        .fetchAll();
    for (const record of resources) {
        if (
            !record._etag ||
            !feed.validUrl(record.url) ||
            !validDate(record.datePublished) ||
            !feed.destinations.includes(record.destination) ||
            record.id !== feed.deliveryId(record.url, record.destination) ||
            !["sent", "failed", "sending", "waiting"].includes(record.state) ||
            (record.state !== "sent" && !Number.isFinite(record.retryAt))
        ) {
            throw new SiteFeedError(500, `Invalid ${feed.type} delivery record`);
        }
        jobs.set(record.id, record);
    }

    // An interrupted enqueue can leave just one waiting record after feed rotation.
    // The query omits sent deliveries outside the feed, so check before recreating one.
    for (const record of resources) {
        if (record.state !== "waiting" || !eligible(record)) continue;
        for (const destination of feed.destinations) {
            const job = waitingDelivery(feed, record, destination);
            if (jobs.has(job.id)) continue;
            const { resource } = await container.item(job.id, job[key]).read();
            if (!resource) jobs.set(job.id, job);
        }
    }
    return [...jobs.values()].filter((job) => job.state !== "sent" && eligible(job));
}

async function save(container, key, record) {
    if (!record._etag) return (await container.items.create(record)).resource;
    return (
        await container.item(record.id, record[key]).replace(record, {
            accessCondition: { type: "IfMatch", condition: record._etag },
        })
    ).resource;
}

// Conflicts are expected when enqueueing or competing for a lease. Result
// writes and lease releases must surface failures, so they call save directly.
async function trySave(container, key, record) {
    try {
        return await save(container, key, record);
    } catch (error) {
        if (error.code === 409 || error.code === 412) return null;
        throw error;
    }
}

// Persist the whole snapshot before any Webmention. A failed result write must
// not strand the other destination or a later entry when the feed rolls over.
async function enqueue(container, key, jobs) {
    for (const job of jobs) {
        if (job._etag) continue;
        const waiting = await trySave(container, key, job);
        // A create conflict leaves this worker without a version it can claim.
        if (waiting) job._etag = waiting._etag;
    }
}

async function readDestination(container, key, destination) {
    // Both feeds use the same Mastodon account. Preserve the original lease key
    // even when the container is partitioned by URL.
    const initial = {
        ...common,
        id: `notes-destination-${destination}`,
        type: "notes-destination",
        url: notes.feedUrl,
        destination,
        retryAt: 0,
    };
    const { resource } = await container.item(initial.id, initial[key]).read();
    if (!resource) return initial;
    if (
        !resource._etag ||
        resource.type !== initial.type ||
        resource.source !== source ||
        resource.destination !== destination ||
        !Number.isFinite(resource.retryAt)
    ) {
        throw new SiteFeedError(500, "Invalid destination record");
    }
    return resource;
}

async function deliver(container, key, job, dryRun) {
    const { url, destination } = job;
    const action = { url, destination };
    const gate = await readDestination(container, key, destination);
    const until = Math.max(job.retryAt, gate.retryAt);
    if (until > Date.now()) return { ...action, outcome: "deferred", retryAt: until };
    if (dryRun) return { ...action, outcome: job.attempts ? "would-retry" : "would-send" };

    // All entries for a destination contend on one ETag. Even a stale read of an
    // idle destination cannot overwrite another worker's lease or Retry-After.
    const leaseUntil = Date.now() + leaseMs;
    const busy = { ...action, outcome: "busy", retryAt: leaseUntil };
    if (!job._etag) return busy;
    const lease = await trySave(container, key, { ...gate, retryAt: leaseUntil });
    if (!lease) return busy;
    if (!lease._etag) {
        throw new SiteFeedError(503, "Could not confirm destination lease", leaseMs / 1000);
    }

    let limited = false;
    try {
        const claimed = await trySave(container, key, {
            ...job,
            state: "sending",
            retryAt: leaseUntil,
            attempts: job.attempts + 1,
        });
        if (!claimed) return busy;
        if (!claimed._etag || leaseUntil <= Date.now() + sendTimeoutMs) {
            throw new SiteFeedError(503, "Could not confirm delivery lease", leaseMs / 1000);
        }

        const { ok, alreadyPublished, syndicationUrl, status, error, retryAfter } =
            await sendWebmention(url, destination, {
                signal: AbortSignal.timeout(sendTimeoutMs),
                redirect: "error",
                captureSyndicationUrl: true,
            });
        if (ok || alreadyPublished) {
            await save(container, key, {
                ...claimed,
                state: "sent",
                status,
                syndicationUrl,
                retryAt: undefined,
                error: undefined,
            });
            return { ...action, outcome: alreadyPublished ? "already-published" : "sent", status };
        }
        const rejected = status >= 400 && status < 500 && status !== 408 && status !== 429;
        const backoff = Math.min(3600, 60 * 2 ** (claimed.attempts - 1));
        const delay = retryAfter || (rejected ? 3600 : backoff);
        const retryAt = Date.now() + delay * 1000;
        limited = status === 429 || Boolean(retryAfter);
        if (limited) {
            // Replace the lease with the cooldown before writing the individual
            // failure, so even an interrupted result write preserves the limit.
            await save(container, key, { ...lease, retryAt });
        }
        await save(container, key, { ...claimed, state: "failed", status, error, retryAt });
        return { ...action, outcome: "failed", status, error, retryAt };
    } finally {
        if (!limited) await save(container, key, { ...lease, retryAt: 0 });
    }
}

async function readBaseline(container, feed) {
    // Use the existing crosspost container without assuming photos use /id.
    const { resource: metadata } = await container.read();
    const paths = metadata.partitionKey.paths;
    if (
        paths.length !== 1 ||
        !["/id", "/source", "/type", "/url", "/partitionKey"].includes(paths[0])
    ) {
        throw new SiteFeedError(500, "Unsupported crosspost container partition key");
    }
    const key = paths[0].slice(1);
    const id = `${feed.name}-baseline`;
    const baselineKey = { ...common, id, type: id, url: feed.feedUrl };
    const { resource: baseline } = await container.item(baselineKey.id, baselineKey[key]).read();
    if (
        baseline &&
        (baseline.type !== baselineKey.type ||
            baseline.source !== source ||
            !validDate(baseline.initializedAt) ||
            !Array.isArray(baseline.urls) ||
            !baseline.urls.length ||
            !baseline.urls.every(feed.validUrl))
    ) {
        throw new SiteFeedError(500, `Invalid ${feed.name} baseline`);
    }
    return { baseline, baselineKey, key };
}

/** Process one public feed using durable, per-destination claims. */
async function processFeed(container, mode, feed) {
    if (!["initialize", "dry-run", "publish"].includes(mode)) {
        throw new SiteFeedError(400, "Expected mode initialize, dry-run or publish");
    }
    const { baseline, baselineKey, key } = await readBaseline(container, feed);
    if (!baseline && mode === "publish") {
        throw new SiteFeedError(409, `Initialize the ${feed.name} baseline before publishing`);
    }
    if (!baseline) {
        const entries = await fetchEntries(feed);
        const urls = entries.map((entry) => entry.url);
        if (mode === "dry-run") {
            return { mode, initialized: false, baselineCount: urls.length, actions: [] };
        }
        const initializedAt = new Date().toISOString();
        try {
            await container.items.create({ ...baselineKey, initializedAt, urls });
        } catch (error) {
            if (error.code === 409)
                throw new SiteFeedError(409, `${feed.name} baseline already exists`);
            throw error;
        }
        return { mode, initialized: true, initializedAt, baselineCount: urls.length, actions: [] };
    }

    const result = {
        mode,
        initialized: true,
        initializedAt: baseline.initializedAt,
        baselineCount: baseline.urls.length,
        actions: [],
    };
    if (mode === "initialize") return result;

    const jobs = await planDeliveries(container, key, baseline, feed, await fetchEntries(feed));
    const dryRun = mode === "dry-run";
    if (!dryRun) await enqueue(container, key, jobs);
    for (const job of jobs) {
        const action = await deliver(container, key, job, dryRun);
        log.log(action.retryAt ? "warn" : "info", "Site Webmention", {
            feed: feed.name,
            mode,
            ...action,
        });
        result.actions.push(action);
    }
    return result;
}

export const processNoteFeed = (container, mode) => processFeed(container, mode, notes);
export const processBlogFeed = (container, mode) => processFeed(container, mode, blog);
