export const destinations = ["mastodon", "bluesky"];
// Keep optional upstream data small enough to save with the delivery result.
const maxSyndicationUrlLength = 512;

/** Match the full, unnormalised permalink so credentials, extra paths and query strings fail. */
export function validatedSyndicationUrl(destination, url) {
    if (typeof url !== "string" || url.length > maxSyndicationUrlLength) return;
    if (destination === "mastodon" && /^https:\/\/social\.lol\/@chrisplusplus\/\d+$/.test(url)) {
        return url;
    }
    if (
        destination === "bluesky" &&
        /^https:\/\/bsky\.app\/profile\/chrismcleod\.dev\/post\/[a-z0-9]+$/.test(url)
    ) {
        return url;
    }
}

/** Retry-After may be a number of seconds or an HTTP date. */
export function retryAfterSeconds(response) {
    const value = response.headers?.get("retry-after");
    if (!value) return 0;
    const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
    return Number.isSafeInteger(Math.ceil(seconds * 1000)) && seconds > 0 ? Math.ceil(seconds) : 0;
}

/** Send one Webmention. Bridgy extracts the content from the source page. */
export async function sendWebmention(
    source,
    destination,
    { signal, redirect, captureSyndicationUrl = false } = {},
) {
    const target = `https://brid.gy/publish/${destination}`;
    try {
        const response = await fetch("https://brid.gy/publish/webmention", {
            method: "POST",
            body: new URLSearchParams({ source, target }),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            signal,
            redirect,
        });
        // A confirmed delivery stays successful even if its permalink is missing or unreadable.
        let alreadyPublished = false;
        let syndicationUrl;
        if (response.status === 400 || response.status === 409) {
            const body = await response.json().catch(() => null);
            alreadyPublished = Boolean(
                body?.original?.url &&
                    typeof body.error === "string" &&
                    /already published/i.test(body.error),
            );
            if (alreadyPublished && captureSyndicationUrl) {
                syndicationUrl = validatedSyndicationUrl(destination, body.original.url);
            }
        } else if (response.ok && captureSyndicationUrl) {
            syndicationUrl = validatedSyndicationUrl(
                destination,
                response.headers?.get("location"),
            );
            if (!syndicationUrl) {
                const body = await response.json().catch(() => null);
                syndicationUrl = validatedSyndicationUrl(destination, body?.url);
            }
        }
        if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
        return {
            ok: response.ok,
            alreadyPublished,
            syndicationUrl,
            status: response.status,
            retryAfter: retryAfterSeconds(response),
        };
    } catch (error) {
        return { ok: false, error: error.name === "TimeoutError" ? "timeout" : "network" };
    }
}
