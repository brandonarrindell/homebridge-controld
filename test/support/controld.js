import { createServer } from 'node:http';
import { eventually, pause } from './wait.js';

export const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A profile the way Control D lists it: a running one has `disable: null` and no `disable_ttl`. */
export const profile = (PK, name, more) => ({
    PK, name, updated: 1766000000, disable: null, stats: null,
    profile: { flt: { count: 3 }, rule: { count: 0 }, da: { do: 1, status: 1 } }, ...more,
});

/**
 * A fake Control D on 127.0.0.1. `profiles` is its state, `requests` what it was asked.
 * `answer.GET` and `answer.PUT` replace the normal answers until they are deleted:
 * `{status, headers, body}`, or `{hang}`, `{drop}`, `{cut}` (stops halfway through the body), `{stall}` (hangs there).
 * `field` is where a pause shows up in the list: `disable_ttl` or `disable`.
 */
export async function fakeControlD(profiles = [profile('aaa1', 'Home'), profile('bbb2', 'Kids')], field = 'disable_ttl') {
    // Seen on the real one: `disable: null` while running, and only `disable_ttl` while paused.
    const mark = (found, until) => {
        delete found.disable;
        delete found.disable_ttl;
        found[until ? field : 'disable'] = until;
    };
    const held = new Map(); // method -> answers that wait
    const controlD = {
        profiles, field, requests: [], answer: {},
        of: method => controlD.requests.filter(r => r.method === method),
        /** Waits for the nth request of a method. */
        asked: (method, n = 1) => eventually(() => controlD.of(method)[n - 1], `${method} number ${n}`),
        /** From now on answers are decided when the request arrives, but leave only at `release(method)`. */
        hold: method => { held.set(method, []); },
        release: method => { const waiting = held.get(method); held.delete(method); for (const send of waiting) send(); },
        pause: (PK, until) => { mark(profiles.find(p => p.PK === PK), until); },
    };
    const normal = ({ method, path, body }) => {
        if (method === 'GET' && path === '/profiles') return { body: { success: true, body: { profiles } } };
        const found = method === 'PUT' && profiles.find(p => path === `/profiles/${p.PK}`);
        if (!found) return { status: 404, body: { success: false } };
        mark(found, body.disable_ttl || null);
        return { body: { success: true, body: { profiles: [found] } } };
    };
    const server = createServer(async (incoming, response) => {
        let text = '';
        for await (const chunk of incoming) text += chunk;
        const { method, url: path, headers } = incoming;
        const request = { method, path, headers, body: text && JSON.parse(text) };
        const reply = controlD.answer[method] ?? normal(request);
        const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {});
        const send = () => {
            if (reply.hang) return;
            if (reply.drop) { incoming.socket.resetAndDestroy(); return; }
            response.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...reply.headers });
            if (!reply.cut && !reply.stall) { response.end(body); return; }
            response.write(body.slice(0, 5), () => { if (reply.cut) pause(20).then(() => incoming.socket.destroy()); });
        };
        controlD.requests.push(request);
        if (held.has(method)) held.get(method).push(send);
        else send();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    controlD.url = `http://127.0.0.1:${server.address().port}`;
    controlD.close = () => { server.closeAllConnections(); server.close(); };
    return controlD;
}
