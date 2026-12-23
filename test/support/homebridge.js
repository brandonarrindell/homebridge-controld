import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format } from 'node:util';
import { fakeControlD } from './controld.js';
import { eventually, pause, realFetch } from './wait.js';

/** The plugin's entry point. CONTROLD_PLUGIN can name another build. */
export const entry = resolve(process.env.CONTROLD_PLUGIN
    ?? fileURLToPath(new URL(`../../out/${process.platform}-${process.arch}/controld.node`, import.meta.url)));
// HOMEBRIDGE can point at another installation, to run the suite against another version.
const from = createRequire(process.env.HOMEBRIDGE ? join(process.env.HOMEBRIDGE, 'x.js') : import.meta.url);
export const homebridge = dirname(dirname(from.resolve('homebridge')));
const { HomebridgeAPI } = await import(pathToFileURL(join(homebridge, 'dist/api.js')));

export const PLUGIN = 'homebridge-controld';
export const PLATFORM = 'ControlDPlatform';
export const TOKEN = 'api.SECRET-0123456789abcdef'; // no line may contain SECRET
const API_URL = 'https://api.controld.com';

// The addon looks these up at each call. Timers that undici and HAP start for themselves keep real time.
const realTimeout = globalThis.setTimeout;
let current; // the running test's Homebridge
globalThis.fetch = (url, init) => {
    current.calls.push({ url: String(url), ...init });
    if (current.offline) return Promise.reject(current.offline);
    if (!String(url).startsWith(`${API_URL}/`)) return Promise.reject(new Error('not Control D'));
    return realFetch(current.controlD.url + String(url).slice(API_URL.length), init);
};
globalThis.setTimeout = (run, delay, ...args) => {
    if (/undici|hap-nodejs/.test(new Error().stack.split('\n')[2])) return realTimeout(run, delay, ...args);
    const timer = { delay, run: () => run(...args), handle: realTimeout(() => {}, 2 ** 30) };
    current.timers.push(timer);
    return timer.handle;
};
AbortSignal.timeout = ms => {
    const controller = new AbortController();
    current.limits.push({ ms, expire: () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')) });
    return controller.signal;
};

const realNow = performance.now.bind(performance);
let ahead = 0;
performance.now = () => realNow() + ahead;
/** Moves the clock the plugin measures durations with. */
export const pass = seconds => { ahead += seconds * 1000; };

const { Service, Characteristic, uuid } = new HomebridgeAPI().hap;
const attached = new Map(); // characteristic -> how often a handler was attached
for (const method of ['onGet', 'onSet']) {
    const original = Characteristic.prototype[method];
    Characteristic.prototype[method] = function (handler) {
        const key = this;
        attached.set(key, { ...attached.get(key), [method]: (attached.get(key)?.[method] ?? 0) + 1 });
        return original.call(this, handler);
    };
}

/** An accessory as Homebridge writes it to its cache. */
const serialize = accessory => JSON.parse(JSON.stringify(accessory.constructor.serialize(accessory)));

/** What version 0.1.0 (TypeScript) left in the cache: it kept Control D's whole answer, and `filteringEnabled`. */
export function savedByOldVersion(profile, filteringEnabled = true) {
    const api = new HomebridgeAPI();
    const accessory = new api.platformAccessory(profile.name, uuid.generate(profile.PK));
    accessory.context.profile = { ...profile, filteringEnabled };
    accessory.getService(Service.AccessoryInformation)
        .setCharacteristic(Characteristic.Manufacturer, 'Control D')
        .setCharacteristic(Characteristic.Model, 'DNS Profile')
        .setCharacteristic(Characteristic.SerialNumber, profile.PK);
    accessory.addService(Service.Switch).setCharacteristic(Characteristic.Name, profile.name)
        .updateCharacteristic(Characteristic.On, filteringEnabled);
    api.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
    return serialize(accessory);
}

const launched = new WeakMap(); // test -> what it launched
/** Shuts down and frees everything first, so a failure can't keep the process alive, and then looks for anything wrong. */
async function finish(homes) {
    for (const home of homes) home.stop();
    await pause(10);
    const left = homes.flatMap(home => home.pending());
    for (const { handle } of left) clearTimeout(handle);
    for (const { controlD } of homes) controlD.close();
    for (const home of homes) {
        assert.ok(home.expected, 'the test has to check the log');
        home.logged(home.expected);
        assert.ok(!/SECRET/.test(home.lines), 'the token was logged');
        assert.deepEqual(home.warnings, []);
        assert.ok(home.calls.every(c => c.url.startsWith(`${API_URL}/`)));
    }
    assert.deepEqual(left.map(timer => timer.delay), [], 'a timer is left after shutdown');
}

/**
 * Runs the plugin the way Homebridge does, with real HAP characteristics, against a fake Control D.
 * Time stands still: the plugin's timer fires at `refresh()`, and a time limit passes at `expire()`.
 * `cached` lists accessories from the cache file, `before` gets the fake Control D before the start.
 * Every test has to state its complete log with `logged()`; nothing may follow it, not even at shutdown.
 */
export async function launch(t, { config, cached = [], profiles, field, before, offline, waits = true } = {}) {
    const lines = [];
    const at = level => (...args) => { lines.push(`${level}: ${format(...args)}`); };
    const log = Object.assign(at('info'), Object.fromEntries(['debug', 'info', 'success', 'warn', 'error'].map(l => [l, at(l)])));
    let running = true;
    const api = new HomebridgeAPI();
    const home = {
        api, lines, offline, calls: [], timers: [], limits: [], registered: [], updated: [], removed: [], warnings: [],
        stop() { if (running) api.signalShutdown(); running = false; },
        /** Compares the whole log, with measured times as N. */
        logged(list) {
            home.expected = list;
            assert.deepEqual(lines.map(l => l.replace(/ in \d+ ms$/, ' in N ms')), list);
        },
        pending: () => home.timers.filter(timer => !timer.handle._destroyed),
        /** Fires the plugin's timer, which must be set to `seconds`, and waits until the refresh is over. */
        async refresh(seconds = 60) {
            await home.startRefresh(seconds);
            await home.refreshed();
        },
        async startRefresh(seconds = 60) {
            const due = () => home.pending().find(timer => timer.delay === seconds * 1000);
            const timer = await eventually(due, 'a timer', 500).catch(() =>
                assert.fail(`no timer of ${seconds} s, but [${home.pending().map(p => p.delay / 1000)}]`));
            clearTimeout(timer.handle);
            home.timers.length = 0;
            home.timers.push(...home.pending());
            timer.run();
        },
        /** Waits until exactly one timer is set. */
        async refreshed() {
            await eventually(() => home.pending().length, 'the next refresh to be planned');
            await pause(2);
            assert.equal(home.pending().length, 1, `timers: ${home.pending().map(p => p.delay)}`);
        },
        /** Lets the newest limit of `seconds` pass. */
        expire: seconds => home.limits.findLast(l => l.ms === seconds * 1000).expire(),
        accessory: PK => home.accessories.find(a => a.UUID === uuid.generate(PK)),
        service: (PK, name = 'Switch') => home.accessory(PK).getService(Service[name]),
        read: (PK, name, service) => home.service(PK, service).getCharacteristic(Characteristic[name]).value,
        on: PK => home.service(PK).getCharacteristic(Characteristic.On),
        // A connection makes HAP validate the request like one from an iPhone.
        get: PK => home.on(PK).handleGetRequest({}),
        set: (PK, value) => home.on(PK).handleSetRequest(value, {}),
        attached: PK => attached.get(home.on(PK)),
        saved: PK => serialize(home.accessory(PK)),
        accessories: [],
    };
    const controlD = home.controlD = await fakeControlD(profiles, field);
    if (!launched.has(t)) { launched.set(t, []); t.after(() => finish(launched.get(t))); }
    launched.get(t).push(home);
    current = home;
    before?.(controlD);

    let Platform;
    api.on('registerPlatform', (platform, constructor, plugin) => {
        assert.deepEqual([platform, plugin], [PLATFORM, PLUGIN]);
        Platform = constructor;
    });
    const watch = accessory => {
        accessory._associatedHAPAccessory.on('characteristic-warning', w => home.warnings.push(w.message));
        home.accessories.push(accessory);
    };
    api.on('registerPlatformAccessories', list => { home.registered.push(...list); list.forEach(watch); });
    api.on('updatePlatformAccessories', list => home.updated.push(...list));
    api.on('unregisterPlatformAccessories', list => {
        home.removed.push(...list);
        home.accessories = home.accessories.filter(a => !list.includes(a));
    });
    const loaded = createRequire(import.meta.url)(entry);
    assert.equal(typeof loaded, 'function');
    loaded(api);
    const platform = new Platform(log, { platform: PLATFORM, name: 'Control D', apiToken: TOKEN, ...config }, api);
    assert.ok(HomebridgeAPI.isDynamicPlatformPlugin(platform));
    for (const saved of cached) {
        const accessory = api.platformAccessory.deserialize(saved);
        watch(accessory);
        platform.configureAccessory(accessory);
    }
    api.signalFinished();
    if (waits) await home.refreshed();
    return home;
}
