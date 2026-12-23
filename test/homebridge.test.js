// The packaged plugin in the real Homebridge program: once on the main bridge, once as a child bridge
// (in two installations, because Homebridge accepts such a platform only once).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fakeControlD, nowSeconds, profile } from './support/controld.js';
import { entry, homebridge, PLATFORM, PLUGIN, savedByOldVersion, TOKEN } from './support/homebridge.js';
import { eventually, realFetch } from './support/wait.js';

const PIN = '482-51-937';
const pack = dirname(entry);
const manifest = JSON.parse(readFileSync(join(pack, 'package.json'), 'utf8'));

test('the package is the addon alone, without JavaScript or dependencies', () => {
    assert.deepEqual([manifest.name, manifest.main, manifest.exports, manifest.dependencies, manifest.scripts],
        [PLUGIN, './controld.node', undefined, undefined, undefined]);
    assert.deepEqual(readdirSync(pack, { recursive: true }).filter(name => /\.[cm]?[jt]s$|node_modules/.test(name)), []);
});

const username = () => [0x0e, ...randomBytes(5)].map(b => b.toString(16).padStart(2, '0')).join(':').toUpperCase();
/** A port that is free now, far from the ones Homebridge uses. */
async function freePort() {
    for (;;) {
        const port = randomInt(20000, 45000);
        const server = createServer();
        const free = await new Promise(resolve => server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true)));
        if (free) { await new Promise(resolve => server.close(resolve)); return port; }
    }
}

async function restart(t, asChild) {
    const paused = nowSeconds() + 86400;
    const profiles = [profile('aaa1', 'Home'), profile('bbb2', 'Kids', { disable_ttl: paused }), profile('ccc3', 'Guests')];
    const controlD = await fakeControlD(profiles);
    const folder = mkdtempSync(join(tmpdir(), 'controld-homebridge-'));
    let program;
    t.after(() => {
        try { process.kill(-program.pid, 'SIGKILL'); } catch { /* everything has ended */ }
        controlD.close();
        rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    });

    const [bridge, child] = await Promise.all([0, 1].map(async () => ({ username: username(), port: await freePort() })));
    const { port } = asChild ? child : bridge;
    const storage = join(folder, 'storage');
    const cache = join(storage, 'accessories', asChild ? `cachedAccessories.${child.username.replaceAll(':', '')}` : 'cachedAccessories');
    const old = [savedByOldVersion(profiles[0]), savedByOldVersion(profiles[1], false), savedByOldVersion(profile('old9', 'Old'))];
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(cache, JSON.stringify(old));
    cpSync(pack, join(folder, 'plugins', PLUGIN), { recursive: true });
    writeFileSync(join(storage, 'config.json'), JSON.stringify({
        bridge: { name: 'Controld Test', pin: PIN, bind: ['127.0.0.1'], advertiser: 'ciao', ...bridge },
        accessories: [],
        platforms: [{ platform: PLATFORM, name: 'Control D', apiToken: TOKEN, refreshInterval: 5,
            _bridge: asChild ? { name: 'Controld Child', ...child } : undefined }],
    }));

    // -C tells the levels apart by their colour, -I lets this test act as the Home app.
    const args = ['-U', storage, '-P', join(folder, 'plugins'), '--strict-plugin-resolution', '-D', '-T', '-C', '-I', '-Q'];
    program = spawn(process.execPath, [join(homebridge, 'bin/homebridge.js'), ...args], {
        cwd: folder, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, HOME: folder, CONTROLD_FAKE: controlD.url, NODE_OPTIONS: `--import=${new URL('support/preload.js', import.meta.url)}` },
    });
    let output = '';
    for (const stream of [program.stdout, program.stderr]) stream.setEncoding('utf8').on('data', text => { output += text; });
    const ended = new Promise(resolve => program.once('close', (code, signal) => resolve({ code, signal })));
    const wait = (check, what) => eventually(() => {
        if (program.exitCode !== null) throw new Error('Homebridge ended');
        return check();
    }, what, 12000).catch(error => { throw new Error(`${error.message}\n${output}`); });
    const LEVELS = { 31: 'error', 33: 'warn', 32: 'success', 90: 'debug' };
    /** What the plugin logged. Homebridge itself uses the same prefix for how it starts. */
    const lines = () => output.split('\n').map(line => line.match(/^\x1b\[36m\[Control D\]\x1b\[39m (?:\x1b\[(\d+)m)?(.*?)(?:\x1b\[39m)?$/))
        .filter(match => match && !/^(Initializing|Child bridge) /.test(match[2]))
        .map(([, colour, text]) => `${LEVELS[colour] ?? 'info'}: ${text}`);

    const ask = async (method, path, body) => {
        const response = await realFetch(`http://127.0.0.1:${port}${path}`,
            { method, body: body && JSON.stringify(body), headers: { 'Content-Type': 'application/hap+json', Authorization: PIN } });
        return response.status === 204 ? undefined : response.json();
    };
    /** The switches the Home app sees, and the ids of their On characteristic. */
    const switches = async () => (await ask('GET', '/accessories')).accessories.slice(1).map(({ aid, services }) => {
        const find = (service, type) => services.find(s => s.type === service).characteristics.find(c => c.type === type);
        const { iid, value } = find('49', '25');
        return { PK: find('3E', '30').value, name: find('49', '23').value, on: Boolean(value), aid, iid };
    });
    const shown = async () => (await switches()).map(({ PK, name, on }) => [PK, name, on]);

    const expected = ['info: Connected to Control D. Profiles: Home, Kids (filtering off), Guests.',
        'warn: Old is no longer in Control D. Its switch will be removed in an hour.', 'info: Home: filtering off for 24 hours'];
    await wait(() => lines().length && /is running on port \d+/.test(output), 'the connection');
    await wait(() => ask('GET', '/accessories').then(() => true, () => false), 'the bridge');
    assert.deepEqual(await shown(), [['aaa1', 'Home', true], ['bbb2', 'Kids', false], ['old9', 'Old', true], ['ccc3', 'Guests', true]]);
    const { aid, iid } = (await switches())[0];
    assert.equal(await ask('PUT', '/characteristics', { characteristics: [{ aid, iid, value: false }] }), undefined);
    assert.deepEqual(controlD.of('PUT').map(r => r.path), ['/profiles/aaa1']);
    await wait(() => controlD.of('GET').length >= 3 && lines().length >= 3, 'two more refreshes');
    assert.deepEqual(lines(), expected);
    assert.deepEqual(await shown(), [['aaa1', 'Home', false], ['bbb2', 'Kids', false], ['old9', 'Old', true], ['ccc3', 'Guests', true]]);

    const began = Date.now();
    program.kill('SIGTERM');
    assert.deepEqual(await ended, { code: 0, signal: null }, output);
    assert.ok(Date.now() - began < 4500, 'Homebridge had to be forced to stop'); // it does that after 5 seconds
    assert.throws(() => process.kill(-program.pid, 0), { code: 'ESRCH' }); // the child bridge has ended too
    assert.deepEqual(lines(), expected);
    assert.ok(!output.includes('SECRET'), 'the token was logged');
    assert.doesNotMatch(output, /ERROR|generated a warning|same UUID|orphaned|DeprecationWarning|You may face/);
    assert.equal(output.match(/Loaded plugin: homebridge-controld@/g).length, 1);

    const saved = JSON.parse(readFileSync(cache, 'utf8'));
    assert.deepEqual(saved.map(a => [a.plugin, a.platform, a.displayName, a.UUID, a.services.length]),
        [...old, savedByOldVersion(profiles[2])].map(a => [PLUGIN, PLATFORM, a.displayName, a.UUID, 2]));
    saved.splice(2, 1); // the one without a profile keeps its old context
    assert.deepEqual(saved.map(a => Object.keys(a.context.profile).sort()), Array(3).fill(['PK', 'disable_ttl', 'filteringEnabled', 'name']));
    assert.deepEqual(saved.map(a => a.context.profile.filteringEnabled), [false, false, true]);
}

describe('Homebridge loads the plugin, restores the old version\'s cache, switches, and stops cleanly', { concurrency: true }, () => {
    test('on the main bridge', { timeout: 28000 }, t => restart(t, false));
    test('as a child bridge', { timeout: 28000 }, t => restart(t, true));
});
