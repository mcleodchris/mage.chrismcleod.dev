import { destinations, retryAfterSeconds, sendWebmention } from "./bridgy.mjs";
import log from "./logger.mjs";

const source = "chrismcleod.dev";
const feedUrl = "https://chrismcleod.dev/follow/notes/feed.json";
const common = { source, partitionKey: source, ttl: -1 };
const baselineKey = { ...common, id: "notes-baseline", type: "notes-baseline", url: feedUrl };
const sendTimeoutMs = 20_000;
const leaseMs = 90_000;

export class NoteFeedError extends Error {
    constructor(status, message, retryAfter) {
        super(message);
        this.status = status;
        this.retryAfter = retryAfter;
    }
}

function validDate(value) {
    const timestamp =
        /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
    const match = typeof value === "string" && timestamp.exec(value);
    if (!match || !Number.isFinite(Date.parse(value))) return false;
    // Date.parse normalises dates such as February 30 into the following month.
    return new Date(match[1]).toISOString().startsWith(match[1]);
}

function validNoteUrl(url) {
    // Match the site's canonical UTC minute permalink before any URL normalisation.
    const permalink = /^https:\/\/chrismcleod\.dev\/notes\/(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)\/$/;
    const match = typeof url === "string" && permalink.exec(url);
    if (!match) return false;
    const [, year, month, day, hour, minute] = match;
    return validDate(`${year}-${month}-${day}T${hour}:${minute}:00Z`);
}

async function fetchNotes() {
    let feed;
    try {
        const response = await fetch(feedUrl, {
            signal: AbortSignal.timeout(15_000),
            redirect: "error",
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new NoteFeedError(
                response.status === 429 ? 503 : 502,
                `Notes feed returned HTTP ${response.status}`,
                retryAfterSeconds(response) || 60,
            );
        }
        feed = await response.json();
    } catch (error) {
        if (error instanceof NoteFeedError) throw error;
        throw new NoteFeedError(502, "Could not fetch or decode the notes feed", 60);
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
        throw new NoteFeedError(502, "Invalid or empty notes feed");
    }
    const notes = new Map();
    for (const [index, item] of feed.items.entries()) {
        if (
            typeof item?.id !== "string" ||
            !item.id.trim() ||
            !validNoteUrl(item.url) ||
            !validDate(item.date_published)
        ) {
            throw new NoteFeedError(502, `Invalid note at feed index ${index}`);
        }
        notes.set(item.url, { url: item.url, datePublished: item.date_published });
    }
    return [...notes.values()];
}

function permalinkMinute(url) {
    return url.split("/").at(-2);
}

function deliveryId(url, destination) {
    return `note-${permalinkMinute(url)}-${destination}`;
}

// A failed delivery can outlive the feed window. Completed records only matter
// when their URL appears again, including after an edit.
async function planDeliveries(container, baseline, notes) {
    const cutoff = Date.parse(baseline.initializedAt);
    const firstMinute = new Date(cutoff).toISOString().replace(/\D/g, "").slice(0, 12);
    const historical = new Set(baseline.urls);
    const eligible = ({ url, datePublished }) => {
        // Old permalinks outside the baseline can resurface with changed metadata.
        const published = Date.parse(datePublished);
        return (
            !historical.has(url) &&
            permalinkMinute(url) >= firstMinute &&
            published > cutoff &&
            published <= Date.now()
        );
    };
    const fresh = notes.filter(eligible);
    const jobs = new Map();
    for (const { url, datePublished } of fresh) {
        for (const destination of destinations) {
            const id = deliveryId(url, destination);
            jobs.set(id, {
                id,
                ...common,
                type: "note",
                url,
                datePublished,
                destination,
                attempts: 0,
            });
        }
    }
    const { resources } = await container.items
        .query({
            query: `SELECT * FROM c WHERE c.type = "note" AND c.source = @source
            AND (c.state != "sent" OR ARRAY_CONTAINS(@urls, c.url))`,
            parameters: [
                { name: "@source", value: source },
                { name: "@urls", value: fresh.map((note) => note.url) },
            ],
        })
        .fetchAll();
    for (const record of resources) {
        if (
            !record._etag ||
            !validNoteUrl(record.url) ||
            !validDate(record.datePublished) ||
            !destinations.includes(record.destination) ||
            record.id !== deliveryId(record.url, record.destination) ||
            !["sent", "failed", "sending", "waiting"].includes(record.state) ||
            (record.state !== "sent" && !Number.isFinite(record.retryAt))
        ) {
            throw new NoteFeedError(500, "Invalid note delivery record");
        }
        if (record.state === "sent" || !eligible(record)) jobs.delete(record.id);
        else jobs.set(record.id, record);
    }
    return [...jobs.values()];
}

async function save(container, key, record) {
    if (!record._etag) return (await container.items.create(record)).resource;
    return (
        await container.item(record.id, record[key]).replace(record, {
            accessCondition: { type: "IfMatch", condition: record._etag },
        })
    ).resource;
}

async function claim(container, key, job, waitUntil) {
    try {
        // An insert wins once. Subsequent attempts must own the version they read.
        return await save(container, key, {
            ...job,
            state: waitUntil ? "waiting" : "sending",
            retryAt: waitUntil || Date.now() + leaseMs,
            attempts: job.attempts + (waitUntil ? 0 : 1),
        });
    } catch (error) {
        if (error.code === 409 || error.code === 412) return null;
        throw error;
    }
}

async function deliver(container, key, job, cooldown, dryRun) {
    const { url, destination } = job;
    const action = { url, destination };
    const until = Math.max(job.retryAt || 0, cooldown[destination] || 0);
    if (until > Date.now()) {
        // Keep new, rate-limited work even if the URL rolls off the next feed.
        if (!dryRun && !job._etag) await claim(container, key, job, until);
        return { ...action, outcome: "deferred", retryAt: until };
    }
    if (dryRun) return { ...action, outcome: job.attempts ? "would-retry" : "would-send" };

    const claimed = await claim(container, key, job);
    if (!claimed) return { ...action, outcome: "busy", retryAt: Date.now() + leaseMs };
    if (!claimed._etag || claimed.retryAt <= Date.now() + sendTimeoutMs) {
        throw new NoteFeedError(503, "Could not confirm note delivery lease", leaseMs / 1000);
    }

    const { ok, alreadyPublished, status, error, retryAfter } = await sendWebmention(
        url,
        destination,
        {
            signal: AbortSignal.timeout(sendTimeoutMs),
            redirect: "error",
        },
    );
    if (ok || alreadyPublished) {
        await save(container, key, {
            ...claimed,
            state: "sent",
            status,
            retryAt: undefined,
            limited: false,
            error: undefined,
        });
        return { ...action, outcome: alreadyPublished ? "already-published" : "sent", status };
    }
    const rejected = status >= 400 && status < 500 && status !== 408 && status !== 429;
    const backoff = Math.min(3600, 60 * 2 ** (claimed.attempts - 1));
    const delay = retryAfter || (rejected ? 3600 : backoff);
    const retryAt = Date.now() + delay * 1000;
    const limited = status === 429 || Boolean(retryAfter);
    if (limited) cooldown[destination] = retryAt;

    await save(container, key, { ...claimed, state: "failed", status, error, retryAt, limited });
    return { ...action, outcome: "failed", status, error, retryAt };
}

async function readBaseline(container) {
    // Use the existing crosspost container without assuming photos use /id.
    const { resource: metadata } = await container.read();
    const paths = metadata.partitionKey.paths;
    if (
        paths.length !== 1 ||
        !["/id", "/source", "/type", "/url", "/partitionKey"].includes(paths[0])
    ) {
        throw new NoteFeedError(500, "Unsupported notes container partition key");
    }
    const key = paths[0].slice(1);
    const { resource: baseline } = await container.item(baselineKey.id, baselineKey[key]).read();
    if (
        baseline &&
        (baseline.type !== baselineKey.type ||
            baseline.source !== source ||
            !validDate(baseline.initializedAt) ||
            !Array.isArray(baseline.urls) ||
            !baseline.urls.length ||
            !baseline.urls.every(validNoteUrl))
    ) {
        throw new NoteFeedError(500, "Invalid notes baseline");
    }
    return { baseline, key };
}

/** Process a snapshot of the notes feed using durable, per-destination claims. */
export async function processNoteFeed(container, mode) {
    if (!["initialize", "dry-run", "publish"].includes(mode)) {
        throw new NoteFeedError(400, "Expected mode initialize, dry-run or publish");
    }
    const { baseline, key } = await readBaseline(container);
    if (!baseline && mode === "publish") {
        throw new NoteFeedError(409, "Initialize the notes baseline before publishing");
    }
    if (!baseline) {
        const notes = await fetchNotes();
        const urls = notes.map((note) => note.url);
        if (mode === "dry-run") {
            return { mode, initialized: false, baselineCount: urls.length, actions: [] };
        }
        const initializedAt = new Date().toISOString();
        try {
            await container.items.create({ ...baselineKey, initializedAt, urls });
        } catch (error) {
            if (error.code === 409) throw new NoteFeedError(409, "Notes baseline already exists");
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

    const jobs = await planDeliveries(container, baseline, await fetchNotes());
    const cooldown = {};
    for (const job of jobs) {
        if (job.limited) {
            cooldown[job.destination] = Math.max(cooldown[job.destination] || 0, job.retryAt);
        }
    }
    for (const job of jobs) {
        const action = await deliver(container, key, job, cooldown, mode === "dry-run");
        log.log(action.retryAt ? "warn" : "info", "Note Webmention", { mode, ...action });
        result.actions.push(action);
    }
    return result;
}
