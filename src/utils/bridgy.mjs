export const destinations = ["mastodon", "bluesky"];

/** Retry-After may be a number of seconds or an HTTP date. */
export function retryAfterSeconds(response) {
    const value = response.headers?.get("retry-after");
    if (!value) return 0;
    const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
    return Number.isSafeInteger(Math.ceil(seconds * 1000)) && seconds > 0 ? Math.ceil(seconds) : 0;
}

/** Send one Webmention. Bridgy extracts the content from the source page. */
export async function sendWebmention(source, destination, { signal, redirect } = {}) {
    const target = `https://brid.gy/publish/${destination}`;
    try {
        const response = await fetch("https://brid.gy/publish/webmention", {
            method: "POST",
            body: new URLSearchParams({ source, target }),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            signal,
            redirect,
        });
        // Bridgy can return an error with the original post after a lost response.
        // Never log or persist its body, which may include account details.
        let alreadyPublished = false;
        if (response.status === 400 || response.status === 409) {
            const body = await response.json().catch(() => null);
            alreadyPublished = Boolean(
                body?.original?.url &&
                    typeof body.error === "string" &&
                    /already published/i.test(body.error),
            );
        } else {
            await response.body?.cancel().catch(() => {});
        }
        return {
            ok: response.ok,
            alreadyPublished,
            status: response.status,
            retryAfter: retryAfterSeconds(response),
        };
    } catch (error) {
        return { ok: false, error: error.name === "TimeoutError" ? "timeout" : "network" };
    }
}
