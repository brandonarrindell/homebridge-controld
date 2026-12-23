// Run by scripts/test-crash.sh, against a build with bugs planted in it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { profile } from '../support/controld.js';
import { launch } from '../support/homebridge.js';

const ERROR = 'error: The Control D plugin had an internal error.';
const connected = names => `info: Connected to Control D. Profiles: ${names}.`;

test('a bug in a refresh is said once, and refreshing goes on', async t => {
    const home = await launch(t);
    home.controlD.profiles[1].name = 'bug-refresh';
    await home.refresh();
    await home.refresh();
    home.controlD.profiles[1].name = 'Kids';
    home.controlD.profiles[0].name = 'House';
    await home.refresh();
    assert.equal(home.read('aaa1', 'Name'), 'House');
    home.logged([connected('Home, Kids'), ERROR]);
});

for (const bug of ['bug-write', 'bug-begin', 'bug-written']) test(`${bug}: HomeKit gets an error, and the switch keeps following Control D`, async t => {
    const home = await launch(t, { profiles: [profile('aaa1', bug), profile('bbb2', 'Kids')] });
    await assert.rejects(home.set('aaa1', false));
    await home.set('bbb2', false);
    home.controlD.pause('aaa1', 4e9);
    await home.refresh(bug === 'bug-begin' ? 2 : 60);
    const lines = home.lines.filter(line => !line.includes('internal error.') && !line.includes('Kids: '));
    assert.deepEqual(lines, bug === 'bug-written' ? [connected(`${bug}, Kids`)] : [connected(`${bug}, Kids`), `info: ${bug}: filtering is now off in Control D`]);
    assert.ok(home.lines.includes(ERROR));
    home.expected = home.lines.map(line => line);
});
