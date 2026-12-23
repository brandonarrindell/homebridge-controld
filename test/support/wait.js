// The harness replaces the global ones.
const later = globalThis.setTimeout;
export const realFetch = globalThis.fetch;

export const pause = ms => new Promise(resolve => later(resolve, ms));

/** Polls until `check()` is truthy, and returns that value. */
export async function eventually(check, what = String(check), ms = 3000) {
    const end = Date.now() + ms;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
        await pause(2);
    }
}
