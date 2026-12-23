// The compiled addon inside Homebridge's own API, against a fake Control D. Nothing leaves this machine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nowSeconds, profile } from './support/controld.js';
import { launch, pass, savedByOldVersion, TOKEN } from './support/homebridge.js';
import { pause } from './support/wait.js';

const DAY = 86400;
const HOW = 'Create one with Write permission under API at https://controld.com/dashboard and enter it in the plugin settings.';
const KEEP = 'Switches keep their last state.';
const CONNECTED = 'info: Connected to Control D. Profiles: Home, Kids.';
const AGAIN = 'info: Control D is answering again';
const NO_TOKEN = `error: The API token is missing or malformed. ${HOW}`;
const UNREADABLE = `warn: Control D sent an unreadable answer. ${KEEP}`;
const status = code => `warn: Control D answered with HTTP ${code}. ${KEEP}`;
const refused = code => `error: Control D refused the API token (HTTP ${code}). ${HOW}`;
/** What fetch rejects with; its message can hold the token. */
const failure = cause => Object.assign(new TypeError(`fetch failed: Bearer ${TOKEN}`), { cause });
const failsToSet = promise => assert.rejects(promise, error => error === -70402); // SERVICE_COMMUNICATION_FAILURE
/** How Control D refuses a token that may not do something. */
const FORBIDDEN = { status: 403, body: { success: false, error: { code: 40301 } } };
const isTomorrow = time => assert.ok(Math.abs(time - nowSeconds() - DAY) <= 2, `${time} is not in 24 hours`);
const list = (...profiles) => ({ body: { success: true, body: { profiles } } });

test('every profile becomes one switch with fixed identities', async t => {
    const home = await launch(t, { profiles: [profile('aaa1', 'Home'), profile('bbb2', 'Kids', { disable_ttl: nowSeconds() + DAY })] });
    assert.deepEqual(home.registered.map(a => [a.UUID, a.displayName]),
        [[home.api.hap.uuid.generate('aaa1'), 'Home'], [home.api.hap.uuid.generate('bbb2'), 'Kids']]);
    for (const [PK, name, on] of [['aaa1', 'Home', true], ['bbb2', 'Kids', false]]) {
        assert.deepEqual(['Manufacturer', 'Model', 'SerialNumber'].map(c => home.read(PK, c, 'AccessoryInformation')), ['Control D', 'DNS Profile', PK]);
        assert.equal(home.accessory(PK).services.length, 2);
        assert.equal(home.service(PK).subtype, undefined);
        assert.equal(home.read(PK, 'Name'), name);
        assert.equal(home.read(PK, 'On'), on);
        assert.equal(await home.get(PK), on);
        const { profile: saved } = home.accessory(PK).context;
        assert.deepEqual(Object.keys(saved).sort(), ['PK', 'disable_ttl', 'filteringEnabled', 'name']);
        assert.deepEqual([saved.PK, saved.name, saved.filteringEnabled], [PK, name, on]);
        assert.equal(saved.disable_ttl > nowSeconds(), !on); // how the old version reads it after a rollback
    }
    assert.equal(home.controlD.requests.length, 1);
    home.logged(['info: Connected to Control D. Profiles: Home, Kids (filtering off).']);
});

test('an unnamed profile is called by its PK, and odd characters in names stay harmless in the log', async t => {
    const home = await launch(t, { profiles: [profile('aaa1', ''), profile('bbb2', 'Kids\r\n\x1b[31mred'), profile('ccc3', '100%s %d')] });
    assert.equal(home.read('aaa1', 'Name'), 'aaa1');
    home.logged(['info: Connected to Control D. Profiles: aaa1, Kids   [31mred, 100%s %d.']);
});

test('accessories of the old version are adopted: same UUIDs, no duplicates, readable before the first answer', async t => {
    const paused = { disable_ttl: nowSeconds() + DAY };
    const profiles = [profile('aaa1', 'Home'), profile('bbb2', 'Kids', paused), profile('ccc3', 'Guests')];
    const cached = [savedByOldVersion(profiles[0]), savedByOldVersion(profiles[1], false),
        savedByOldVersion(profile('ccc3', 'Guests', { disable_ttl: nowSeconds() - 5 }), false)];
    const home = await launch(t, { profiles, cached, waits: false, before: c => c.hold('GET') });
    await home.controlD.asked('GET');
    assert.deepEqual(await Promise.all(['aaa1', 'bbb2', 'ccc3'].map(home.get)), [true, false, true]);
    home.logged([]);
    home.controlD.release('GET');
    await home.refreshed();
    assert.deepEqual(await Promise.all(['aaa1', 'bbb2', 'ccc3'].map(home.get)), [true, false, true]);
    assert.deepEqual([home.registered.length, home.removed.length], [0, 0]);
    assert.deepEqual(home.updated.map(a => a.UUID).sort(), cached.map(a => a.UUID).sort()); // each once, for the new format
    for (const PK of ['aaa1', 'bbb2', 'ccc3']) {
        assert.equal(home.accessory(PK).services.length, 2);
        assert.deepEqual(Object.keys(home.accessory(PK).context.profile).sort(), ['PK', 'disable_ttl', 'filteringEnabled', 'name']);
    }
    await home.set('aaa1', false);
    assert.equal(home.controlD.of('PUT')[0].path, '/profiles/aaa1');
    home.logged(['info: Connected to Control D. Profiles: Home, Kids (filtering off), Guests.', 'info: Home: filtering off for 24 hours']);
});

test('what the old version switched itself reads right, although it left the pause time from before', async t => {
    const stale = profile('bbb2', 'Kids', { disable_ttl: nowSeconds() + DAY });
    const cached = [savedByOldVersion(profile('aaa1', 'Home'), false), savedByOldVersion(stale, true)];
    const home = await launch(t, { cached, waits: false, before: c => c.hold('GET') });
    assert.deepEqual(await Promise.all(['aaa1', 'bbb2'].map(home.get)), [false, true]);
    home.logged([]);
});

test('a restored accessory is saved again only when its name or state changed', async t => {
    const first = await launch(t);
    first.stop();
    first.logged([CONNECTED]);
    const home = await launch(t, { cached: ['aaa1', 'bbb2'].map(first.saved) });
    await home.refresh();
    assert.equal(home.updated.length, 0);

    home.controlD.profiles[0].name = 'House';
    await home.refresh();
    await home.refresh();
    assert.equal(home.read('aaa1', 'Name'), 'House');
    assert.equal(home.accessory('aaa1').context.profile.name, 'House');
    assert.deepEqual(home.updated.map(a => a.UUID), [home.accessory('aaa1').UUID]);

    home.controlD.pause('bbb2', nowSeconds() + DAY);
    await home.refresh();
    await home.refresh();
    assert.equal(home.accessory('bbb2').context.profile.filteringEnabled, false);
    assert.deepEqual(home.updated.map(a => a.UUID), ['aaa1', 'bbb2'].map(PK => home.accessory(PK).UUID));
    assert.deepEqual([home.registered.length, home.removed.length], [0, 0]);
    home.logged([CONNECTED, 'info: Kids: filtering is now off in Control D']);
});

test('switching sends the documented requests and is remembered', async t => {
    const home = await launch(t, { config: { apiToken: ` ${TOKEN}\n` } });
    await home.set('aaa1', false);
    assert.equal(await home.get('aaa1'), false);
    await home.refresh();
    await home.set('aaa1', true);
    assert.equal(await home.get('aaa1'), true);
    await home.refresh();
    const sent = home.controlD.requests;
    assert.deepEqual(sent.map(r => [r.method, r.path]),
        [['GET', '/profiles'], ['PUT', '/profiles/aaa1'], ['GET', '/profiles'], ['PUT', '/profiles/aaa1'], ['GET', '/profiles']]);
    for (const { headers } of sent) assert.deepEqual([headers.authorization, headers['content-type']], [`Bearer ${TOKEN}`, 'application/json']);
    isTomorrow(sent[1].body.disable_ttl);
    assert.deepEqual([sent[1].body, sent[3].body], [{ disable_ttl: sent[1].body.disable_ttl }, { disable_ttl: 0 }]);
    assert.deepEqual(home.limits.map(l => l.ms), [10000, 8000, 10000, 8000, 10000]);
    assert.ok(home.calls.every(c => c.signal instanceof AbortSignal));
    home.logged([CONNECTED, 'info: Home: filtering off for 24 hours', 'info: Home: filtering on']);
});

for (const field of ['disable_ttl', 'disable']) {
    test(`a pause is read from ${field}, and ends by itself between two refreshes`, async t => {
        const now = nowSeconds();
        const profiles = [['p1', now + DAY], ['p2', now - 5], ['p3', 0], ['p4', null], ['p5', now + 2]]
            .map(([PK, time]) => profile(PK, PK.toUpperCase(), { [field]: time }));
        const home = await launch(t, { profiles, field });
        const read = () => Promise.all(profiles.map(p => p.PK).map(home.get));
        assert.deepEqual(await read(), [false, true, true, true, false]);
        await pause((now + 2) * 1000 - Date.now() + 20);
        assert.deepEqual(await read(), [false, true, true, true, true]);
        assert.equal(home.controlD.requests.length, 1); // reads never ask Control D
        await home.refresh();
        home.controlD.pause('p1', null);
        home.controlD.pause('p2', nowSeconds() + DAY);
        await home.refresh();
        await home.refresh();
        assert.deepEqual(['p1', 'p2', 'p5'].map(PK => home.read(PK, 'On')), [true, false, true]);
        home.logged(['info: Connected to Control D. Profiles: P1 (filtering off), P2, P3, P4, P5 (filtering off).',
            'info: P5: filtering is now on in Control D', 'info: P1: filtering is now on in Control D', 'info: P2: filtering is now off in Control D']);
    });
}

const FAILURES = [
    ['503', { GET: { status: 503, body: `<html>${TOKEN}` } }, status(503)],
    ['another good-looking status', { GET: { ...list(profile('aaa1', 'Home')), status: 201 } }, status(201)],
    ['401', { GET: { status: 401 } }, refused(401), 300],
    ['403', { GET: FORBIDDEN }, refused(403), 300],
    ['a 403 that is not from Control D', { GET: { status: 403, body: '<html>' } }, status(403)],
    ['malformed JSON', { GET: { body: `{"${TOKEN}` } }, UNREADABLE],
    ['success: false', { GET: { body: { ...list(profile('aaa1', 'Home')).body, success: false } } }, UNREADABLE],
    ['an empty list', { GET: list() }, `warn: Control D listed no profiles. ${KEEP}`],
    ['a dropped connection', { GET: { drop: true } }, `warn: Can't reach Control D (ECONNRESET). ${KEEP}`],
    ['an answer that breaks off', { GET: { ...list(profile('aaa1', 'Home')), cut: true } }, `warn: Can't reach Control D (UND_ERR_SOCKET). ${KEEP}`],
    ['no network', failure({ code: 'ENOTFOUND' }), `warn: Can't reach Control D (ENOTFOUND). ${KEEP}`],
    ['an unexplained failure', failure(), `warn: Can't reach Control D (network error). ${KEEP}`],
    ['no answer', { GET: { hang: true } }, `warn: Control D took longer than 10 seconds to answer. ${KEEP}`],
    ['an answer that never ends', { GET: { stall: true, body: '{"success"' } }, `warn: Control D took longer than 10 seconds to answer. ${KEEP}`],
];
FAILURES.push(['a wrong token (HTTP 400 with code 40001, as Control D really answers)',
    { GET: { status: 400, body: { body: [], success: false, error: { message: 'Invalid session, please login again.', code: 40001 } } } }, refused(400), 300],
['another HTTP 400', { GET: { status: 400, body: { success: false, error: { code: 40003 } } } }, status(400)]);
for (const [name, problem, line, wait = 60] of FAILURES) {
    test(`${name} is reported once, changes nothing, and clears by itself`, async t => {
        const fail = async (home, start, n = home.controlD.of('GET').length + 1) => {
            if (problem instanceof Error) home.offline = problem;
            else home.controlD.answer = problem;
            await start();
            if (problem.GET?.hang || problem.GET?.stall) {
                await home.controlD.asked('GET', n);
                await pause(15);
                home.expire(10);
            }
            await home.refreshed();
        };
        const recover = home => { home.offline = undefined; home.controlD.answer = {}; };

        const home = await launch(t, { profiles: [profile('aaa1', 'Home'), profile('bbb2', 'Kids', { disable: nowSeconds() + DAY })], field: 'disable' });
        await fail(home, () => home.startRefresh());
        await fail(home, () => home.startRefresh(wait));
        await fail(home, () => home.startRefresh(wait));
        assert.deepEqual([await home.get('aaa1'), await home.get('bbb2')], [true, false]);
        assert.deepEqual([home.registered.length, home.removed.length], [2, 0]);
        recover(home);
        await home.refresh(wait);
        await home.refresh();
        home.logged(['info: Connected to Control D. Profiles: Home, Kids (filtering off).', line, AGAIN]);
        home.stop();

        // The same at the start: only the connection is news when it ends.
        const late = await launch(t, { cached: [savedByOldVersion(profile('aaa1', 'Home'))], waits: false,
            offline: problem instanceof Error ? problem : undefined, before: c => { if (!(problem instanceof Error)) c.answer = problem; } });
        await fail(late, () => {}, 1);
        assert.equal(await late.get('aaa1'), true);
        assert.deepEqual([late.registered.length, late.removed.length], [0, 0]);
        recover(late);
        await late.refresh(wait);
        assert.deepEqual(late.registered.map(a => a.displayName), ['Kids']);
        late.logged([line, CONNECTED]);
    });
}

test('an answer of any wrong shape is unreadable and removes nothing', async t => {
    const home = await launch(t);
    const good = profile('aaa1', 'Home');
    const bodies = ['', 'null', '[]', '5', { success: true }, { success: true, body: null }, { success: true, body: { profiles: {} } },
        ...['true', 1].map(success => ({ success, body: { profiles: [good] } })),
        ...[null, 'x', { name: 'x' }, { PK: '', name: 'x' }, { PK: 5, name: 'x' }, { PK: 'x' }, { PK: 'x', name: null }]
            .map(bad => ({ success: true, body: { profiles: [good, bad] } }))];
    for (const body of bodies) {
        home.controlD.answer.GET = { body };
        await home.refresh();
        assert.equal(home.lines.length, 2, JSON.stringify(body));
    }
    assert.deepEqual([home.registered.length, home.removed.length], [2, 0]);
    home.logged([CONNECTED, UNREADABLE]);
});

test('a problem gives one line until it clears, whatever the errors are; only a refused token is worth a second', async t => {
    const home = await launch(t);
    const { controlD } = home;
    controlD.answer.GET = { status: 503 };
    await home.refresh();
    controlD.answer.GET = { body: 'oops' };
    await home.refresh();
    home.offline = failure({ code: 'ENOTFOUND' });
    await home.refresh();
    home.offline = undefined;
    controlD.answer.GET = { status: 401 };
    await home.refresh();
    controlD.answer.GET = { status: 500 };
    await home.refresh(300);
    controlD.answer.GET = list();
    await home.refresh();
    delete controlD.answer.GET;
    await home.refresh();
    controlD.answer.GET = { status: 500 };
    await home.refresh();
    home.logged([CONNECTED, status(503), refused(401), AGAIN, status(500)]);
});

test('Retry-After is honoured up to an hour, and never shortens the interval', async t => {
    const home = await launch(t);
    let wait = 60;
    for (const [header, next] of [['600', 600], ['5', 60], ['99999', 3600], ['Wed, 21 Oct 2037 07:28:00 GMT', 60], [undefined, 60]]) {
        home.controlD.answer.GET = { status: 429, headers: header && { 'Retry-After': header } };
        await home.refresh(wait);
        wait = next;
    }
    delete home.controlD.answer.GET;
    await home.refresh(wait);
    home.logged([CONNECTED, status(429), AGAIN]);
});

test('a refused token is not tried more often than the interval says', async t => {
    const home = await launch(t, { config: { refreshInterval: 900 } });
    home.controlD.answer.GET = FORBIDDEN;
    await home.refresh(900);
    await home.refresh(900);
    home.logged([CONNECTED, refused(403)]);
});

test('profiles come at once, and go after an hour of good answers without them', async t => {
    const leaving = name => `warn: ${name} is no longer in Control D. Its switch will be removed in an hour.`;
    const gone = name => `info: Removed the switch for ${name}, which is no longer in Control D`;
    const home = await launch(t, { cached: [savedByOldVersion(profile('old9', 'Old'))] });
    const { controlD } = home;
    controlD.profiles.push(profile('ccc3', 'Guests', { disable_ttl: nowSeconds() + DAY }));
    await home.refresh();
    assert.equal(await home.get('ccc3'), false);
    pass(3590);
    await home.refresh();
    assert.equal(home.removed.length, 0);
    pass(20);
    controlD.answer.GET = { status: 503 };
    await home.refresh(); // an error is no reason to remove anything
    assert.equal(home.removed.length, 0);
    delete controlD.answer.GET;
    await home.refresh();
    assert.deepEqual(home.removed.map(a => a.displayName), ['Old']);

    const [guests] = controlD.profiles.splice(2, 1);
    await home.refresh(); // missing
    pass(3000);
    controlD.profiles.push(guests);
    await home.refresh(); // back
    controlD.profiles.pop();
    await home.refresh(); // missing again, so the hour starts again
    pass(3000);
    await home.refresh();
    assert.equal(home.removed.length, 1);
    pass(3601);
    controlD.hold('PUT');
    const change = failsToSet(home.set('ccc3', true)); // still being changed
    await controlD.asked('PUT');
    await home.refresh();
    assert.equal(home.removed.length, 1);
    controlD.release('PUT');
    await change;
    await home.refresh(2);
    assert.deepEqual(home.removed.map(a => a.UUID), ['old9', 'ccc3'].map(PK => home.api.hap.uuid.generate(PK)));
    controlD.profiles.push(guests);
    await home.refresh();
    assert.equal(home.registered.at(-1).UUID, home.api.hap.uuid.generate('ccc3'));
    home.logged([CONNECTED, leaving('Old'), 'info: Added a switch for Guests', status(503), AGAIN, gone('Old'), leaving('Guests'), leaving('Guests'),
        'warn: Guests: filtering could not be turned on. Control D answered with HTTP 404.', gone('Guests'), 'info: Added a switch for Guests']);
});

test('the token of another account does not take the switches away', async t => {
    const home = await launch(t, { cached: [savedByOldVersion(profile('aaa1', 'Home'))], profiles: [profile('zzz9', 'Stranger')] });
    await home.refresh();
    await home.refresh();
    assert.equal(home.removed.length, 0);
    home.logged(['info: Connected to Control D. Profiles: Stranger.', 'warn: Home is no longer in Control D. Its switch will be removed in an hour.']);
});

test('a pause in a form the plugin does not know changes no switch', async t => {
    const home = await launch(t);
    await home.set('aaa1', false);
    for (const disable of ['2026-12-24T10:00:00Z', true, { until: 1 }, 86400]) {
        home.controlD.profiles[0].disable = disable;
        await home.refresh();
        assert.equal(await home.get('aaa1'), false);
    }
    home.logged([CONNECTED, 'info: Home: filtering off for 24 hours', UNREADABLE]);
});

test('the first answer corrects a restored switch without calling it a change', async t => {
    const home = await launch(t, { cached: [savedByOldVersion(profile('aaa1', 'Home'))], profiles: [profile('aaa1', 'Home', { disable_ttl: nowSeconds() + DAY })] });
    assert.equal(home.read('aaa1', 'On'), false);
    home.logged(['info: Connected to Control D. Profiles: Home (filtering off).']);
});

test('a change that fails during a refresh gets another refresh 2 seconds later, once', async t => {
    const home = await launch(t);
    home.controlD.hold('GET');
    await home.startRefresh();
    await home.controlD.asked('GET', 2);
    home.controlD.answer.PUT = { status: 502 };
    await failsToSet(home.set('aaa1', false));
    assert.equal(home.pending().length, 0);
    home.controlD.release('GET');
    await home.refreshed();
    await home.refresh(2);
    await home.refresh(60);
    home.logged([CONNECTED, 'warn: Home: filtering could not be turned off. Control D answered with HTTP 502.']);
});

test('an odd PK cannot change the path of a request, and a cached accessory without one refuses changes', async t => {
    const broken = savedByOldVersion(profile('old9', 'Old'));
    broken.context = {};
    const home = await launch(t, { cached: [broken], profiles: [profile('../a?b/c', 'Odd')] });
    await failsToSet(home.set('../a?b/c', false));
    await failsToSet(home.set('old9', false));
    assert.deepEqual(home.controlD.of('PUT').map(r => r.path), ['/profiles/..%2Fa%3Fb%2Fc']);
    home.logged(['info: Connected to Control D. Profiles: Odd.', 'warn: Old is no longer in Control D. Its switch will be removed in an hour.',
        'warn: Odd: filtering could not be turned off. Control D answered with HTTP 404.']);
});

test('nothing Homebridge or JavaScript throws can crash the process', async t => {
    const home = await launch(t);
    const { now } = Date;
    const [timer] = home.pending();
    clearTimeout(timer.handle);
    home.timers.length = 0;
    Date.now = () => { throw new Error('no'); };
    try { timer.run(); } finally { Date.now = now; }
    await home.refreshed();
    home.logged([CONNECTED]);
});

test('an answer from before, during or after a switch change does not undo it', async t => {
    const orders = [
        ['refresh', 'change', 'change ends', 'refresh ends'],
        ['refresh', 'change', 'refresh ends', 'change ends'],
        ['change', 'refresh', 'change ends', 'refresh ends'],
        ['change', 'refresh', 'refresh ends', 'change ends'],
    ];
    const home = await launch(t);
    const { controlD } = home;
    const expected = [CONNECTED];
    for (const order of orders) {
        controlD.answer.GET = list(profile('aaa1', 'Home'), profile('bbb2', 'Kids')); // it doesn't know of the change
        const [gets, puts] = ['GET', 'PUT'].map(method => controlD.of(method).length + 1);
        let change;
        const steps = {
            refresh: async () => { controlD.hold('GET'); await home.startRefresh(); await controlD.asked('GET', gets); },
            change: async () => { controlD.hold('PUT'); change = home.set('aaa1', false); await controlD.asked('PUT', puts); },
            'refresh ends': async () => { controlD.release('GET'); await home.refreshed(); },
            'change ends': async () => { controlD.release('PUT'); await change; },
        };
        for (const step of order) await steps[step]();
        assert.equal(home.read('aaa1', 'On'), false, String(order));
        assert.equal(await home.get('aaa1'), false, String(order));
        await home.refresh(); // this one began after the change, so it counts
        assert.equal(await home.get('aaa1'), true, String(order));
        expected.push('info: Home: filtering off for 24 hours', 'info: Home: filtering is now on in Control D');
    }
    home.logged(expected);
});

test('a refresh that sees a change before Control D has confirmed it does not report it', async t => {
    const home = await launch(t);
    home.controlD.hold('PUT'); // it takes effect at once, only the answer is late
    const change = home.set('aaa1', false);
    await home.controlD.asked('PUT');
    await home.refresh();
    assert.equal(home.read('aaa1', 'On'), true);
    home.controlD.release('PUT');
    await change;
    await home.refresh();
    assert.equal(await home.get('aaa1'), false);
    home.logged([CONNECTED, 'info: Home: filtering off for 24 hours']);
});

test('changes of one switch are sent one by one in order, also after a failed one, and never wait for another switch', async t => {
    const home = await launch(t);
    const { controlD } = home;
    controlD.hold('PUT');
    controlD.answer.PUT = { status: 500 };
    const failed = failsToSet(home.set('aaa1', false));
    await controlD.asked('PUT');
    delete controlD.answer.PUT;
    const rest = [true, false, true].map(value => home.set('aaa1', value));
    const other = home.set('bbb2', false);
    await controlD.asked('PUT', 2);
    await pause(20);
    assert.deepEqual(controlD.of('PUT').map(r => r.path), ['/profiles/aaa1', '/profiles/bbb2']);
    controlD.release('PUT');
    await Promise.all([failed, ...rest, other]);
    const sent = controlD.of('PUT').filter(r => r.path === '/profiles/aaa1').map(r => r.body.disable_ttl);
    assert.deepEqual(sent.map(Boolean), [true, false, true, false]);
    assert.deepEqual([await home.get('aaa1'), await home.get('bbb2')], [true, false]);
    await home.refresh(2);
    const order = home.lines.filter(l => l.includes('Home: '));
    assert.deepEqual(order, ['warn: Home: filtering could not be turned off. Control D answered with HTTP 500.',
        'info: Home: filtering on', 'info: Home: filtering off for 24 hours', 'info: Home: filtering on']);
    // Only the other switch's line may stand anywhere.
    home.logged([CONNECTED, ...order.toSpliced(home.lines.indexOf('info: Kids: filtering off for 24 hours') - 1, 0, 'info: Kids: filtering off for 24 hours')]);
});

test('a failed change keeps the state, says why, and shows the real state 2 seconds later', async t => {
    const home = await launch(t);
    const { controlD } = home;
    const said = (sentence, level = 'warn') => `${level}: Home: filtering could not be turned off. ${sentence}`;
    const cases = [
        [{ status: 503 }, said('Control D answered with HTTP 503.')],
        [{ status: 401 }, said(refused(401).slice(7), 'error')],
        [FORBIDDEN, said(refused(403).slice(7), 'error')],
        [{ status: 429 }, said('Control D answered with HTTP 429.')],
        [{ body: { success: false } }, said('Control D sent an unreadable answer.')],
        [{ body: `<html>${TOKEN}` }, said('Control D sent an unreadable answer.')],
        [{ drop: true }, said('Can\'t reach Control D (ECONNRESET).')],
        [failure({ code: 'ENOTFOUND' }), said('Can\'t reach Control D (ENOTFOUND).')],
        [failure(), said('Can\'t reach Control D (network error).')],
        [{ hang: true }, said('Control D took longer than 8 seconds to answer.')],
    ];
    for (const [problem] of cases) {
        if (problem instanceof Error) home.offline = problem;
        else controlD.answer.PUT = problem;
        const asked = controlD.of('PUT').length + 1;
        const change = failsToSet(home.set('aaa1', false));
        if (problem.hang) { await controlD.asked('PUT', asked); home.expire(8); }
        await change;
        home.offline = undefined;
        delete controlD.answer.PUT;
        assert.equal(home.read('aaa1', 'On'), true);
        assert.equal(await home.get('aaa1'), true);
        assert.equal(home.accessory('aaa1').context.profile.filteringEnabled, true);
        // Control D is not asked again at once when it refuses the token or is too busy.
        await home.refresh([401, 403, 429].includes(problem.status) ? 60 : 2);
    }
    // It did reach Control D after all.
    controlD.answer.PUT = { status: 502 };
    await failsToSet(home.set('aaa1', false));
    controlD.pause('aaa1', nowSeconds() + DAY);
    await home.refresh(2);
    assert.equal(home.read('aaa1', 'On'), false);
    await failsToSet(home.set('aaa1', true));
    assert.equal(await home.get('aaa1'), false);
    await home.refresh(2);
    await home.refresh();
    home.logged([CONNECTED, ...cases.map(([, line]) => line), said('Control D answered with HTTP 502.'), 'info: Home: filtering is now off in Control D',
        'warn: Home: filtering could not be turned on. Control D answered with HTTP 502.']);
});

test('without a usable token nothing is requested, and restored switches stay but refuse changes', async t => {
    const tokens = [undefined, null, '', ' \n', 12345, {}, 'api.SECRET\nabc', 'api.SECRET\0abc', 'api.SECRET\u20acabc'];
    for (const apiToken of tokens) {
        const home = await launch(t, { config: { apiToken }, cached: [savedByOldVersion(profile('aaa1', 'Home'))], waits: false });
        assert.equal(await home.get('aaa1'), true);
        await failsToSet(home.set('aaa1', false));
        assert.equal(await home.get('aaa1'), true);
        await pause(5);
        assert.deepEqual([home.calls, home.registered, home.removed, home.pending()].map(l => l.length), [0, 0, 0, 0]);
        home.logged([NO_TOKEN]);
        home.stop();
    }
});

for (const [name, values] of [
    ['refreshInterval is held to 5 seconds to an hour, and anything but a positive number means a minute', [
        [undefined, 60], [30, 30], [5, 5], [1, 5], [3600, 3600], [86400, 3600], [0, 60], [-30, 60], [NaN, 60], [null, 60], ['abc', 60], [{}, 60]]],
    ['refreshInterval may be a number written as text, as before, but nothing else', [['30', 30], ['', 60], [true, 60], [[30], 60]]],
]) test(name, async t => {
    for (const [refreshInterval, seconds] of values) {
        const home = await launch(t, { config: { refreshInterval } });
        assert.deepEqual(home.pending().map(p => p.delay), [seconds * 1000], String(refreshInterval));
        home.logged([CONNECTED]);
        home.stop();
    }
});

test('a profile Homebridge makes no accessory for is skipped, said once, and tried again', async t => {
    const home = await launch(t);
    const Accessory = home.api.platformAccessory;
    home.api.platformAccessory = class { constructor() { throw new Error('no'); } };
    home.controlD.profiles.push(profile('ccc3', 'Guests'));
    await home.refresh();
    await home.refresh();
    assert.deepEqual([home.registered.length, home.removed.length], [2, 0]);
    home.api.platformAccessory = Accessory;
    await home.refresh();
    assert.equal(await home.get('ccc3'), true);
    home.logged([CONNECTED, 'warn: Homebridge could not make a switch for Guests', 'info: Added a switch for Guests']);
});

test('many refreshes attach no further handlers, listeners or services', async t => {
    const home = await launch(t, { cached: [savedByOldVersion(profile('aaa1', 'Home'))] });
    const count = emitter => emitter.eventNames().reduce((sum, name) => sum + emitter.listenerCount(name), 0);
    const listeners = () => [count(home.api), count(process), ...home.accessories.flatMap(a =>
        [count(a), count(a._associatedHAPAccessory), ...a.services.flatMap(s => [count(s), ...s.characteristics.map(count)])])];
    const before = listeners();
    for (let i = 0; i < 40; i++) {
        home.controlD.answer.GET = i % 4 === 1 ? { status: 503 } : undefined;
        home.controlD.pause('aaa1', i % 4 === 2 ? nowSeconds() + DAY : null);
        await home.refresh();
    }
    assert.deepEqual(listeners(), before);
    for (const PK of ['aaa1', 'bbb2']) assert.deepEqual(home.attached(PK), { onGet: 1, onSet: 1 });
    assert.equal(home.controlD.requests.length, 41);
    home.logged([CONNECTED, ...Array(10).fill([status(503), AGAIN, 'info: Home: filtering is now off in Control D',
        'info: Home: filtering is now on in Control D']).flat()]);
});

test('debug logs each request, without the token', async t => {
    const home = await launch(t, { config: { debug: true } });
    await home.set('aaa1', false);
    home.controlD.answer.GET = { status: 503 };
    await home.refresh();
    home.offline = failure({ code: 'ENOTFOUND' });
    await home.refresh();
    home.offline = undefined;
    home.controlD.answer.GET = { hang: true };
    await home.startRefresh();
    await home.controlD.asked('GET', 3);
    home.expire(10);
    await home.refreshed();
    home.logged(['info: GET /profiles: HTTP 200 in N ms', CONNECTED, 'info: PUT /profiles/aaa1: HTTP 200 in N ms', 'info: Home: filtering off for 24 hours',
        'info: GET /profiles: HTTP 503 in N ms', status(503), 'info: GET /profiles: ENOTFOUND in N ms', 'info: GET /profiles: timeout in N ms']);
});

test('shutdown during a refresh or a change is silent and leaves no timer', async t => {
    for (const problem of [undefined, { status: 503 }]) {
        const home = await launch(t, { cached: [savedByOldVersion(profile('aaa1', 'Home'))] });
        const { controlD } = home;
        controlD.answer = { GET: problem ?? list(profile('ccc3', 'Guests')), PUT: problem };
        controlD.hold('GET');
        controlD.hold('PUT');
        await home.startRefresh();
        const change = home.set('aaa1', false).then(() => 'done', () => 'failed');
        await Promise.all([controlD.asked('GET', 2), controlD.asked('PUT')]);
        const counts = () => [home.registered.length, home.updated.length, home.removed.length];
        const before = counts();
        home.stop();
        controlD.release('GET');
        controlD.release('PUT');
        await change;
        await pause(30);
        assert.deepEqual(counts(), before);
        assert.equal(home.pending().length, 0);
        assert.equal(controlD.requests.length, 3);
        home.logged([CONNECTED]);
    }
});

test('after shutdown a waiting change is refused unsent, and debug is silent too', async t => {
    const home = await launch(t, { config: { debug: true } });
    home.controlD.hold('PUT');
    home.controlD.hold('GET');
    await home.startRefresh();
    const sending = home.set('aaa1', false);
    const waiting = failsToSet(home.set('aaa1', true));
    await home.controlD.asked('PUT');
    await home.controlD.asked('GET', 2);
    home.stop();
    home.controlD.release('PUT');
    home.controlD.release('GET');
    await sending;
    await waiting;
    assert.equal(home.controlD.of('PUT').length, 1);
    home.logged(['info: GET /profiles: HTTP 200 in N ms', CONNECTED]);
});

test('shutdown clears the timer of an idle plugin at once', async t => {
    const home = await launch(t);
    assert.equal(home.pending().length, 1);
    home.stop();
    assert.equal(home.pending().length, 0);
    home.logged([CONNECTED]);
});
