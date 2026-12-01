// A numeric id from a URL path segment: digits only, so "12abc" or "1e3" is not
// pipeline 12 or 1000 (parseInt and Number would accept them). Null when it is not one.
export function parseId(raw: unknown): number | null {
    if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw)) return null;
    return Number(raw);
}
