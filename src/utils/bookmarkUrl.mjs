/** Parse a web address without changing the original spelling saved for citation matching. */
export function parseBookmarkUrl(value) {
    if (typeof value !== "string") return null;
    const address = value.trim();
    if (
        !/^https?:\/\/[^/\\]/i.test(address) ||
        /[\s\\\p{Cc}]/u.test(address) ||
        !URL.canParse(address)
    ) {
        return null;
    }
    const url = new URL(address);
    return url.username || url.password ? null : url;
}
