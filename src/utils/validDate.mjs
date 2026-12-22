export function validDate(value) {
    const timestamp =
        /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
    const match = typeof value === "string" && timestamp.exec(value);
    if (!match || !Number.isFinite(Date.parse(value))) return false;
    // Date.parse normalises dates such as February 30 into the following month.
    return new Date(match[1]).toISOString().startsWith(match[1]);
}
