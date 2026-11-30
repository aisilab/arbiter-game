import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStage } from '../client/stage.ts';
import { worldFor } from '../client/worlds.ts';

const base = ['configure', 'say', 'clearBubbles', 'resetPosition', 'setEnabled', 'setCovered', 'focus', 'think', 'speak'];
function setup({ walk = true } = {}) {
  const calls = [];
  const fake = name => {
    const o = Object.fromEntries(base.map(m => [m, () => {}]));
    if (walk) o.walkTo = (...a) => { calls.push([name, 'walkTo', ...a]); return Promise.resolve(); };
    return o;
  };
  const stage = createStage({ station: () => fake('station'), roundtable: () => fake('roundtable'), show: () => {} });
  return { stage, calls };
}
const grove = worldFor('grove'), friends = worldFor('friends');

test('forwards_to_active_scene', async () => {
  const { stage, calls } = setup();
  stage.configure(grove, [{ id: 'momo' }]);
  await stage.walkTo('momo');
  await stage.walkTo('briefing', { instant: true });
  assert.deepEqual(calls, [['station', 'walkTo', 'momo', undefined], ['station', 'walkTo', 'briefing', { instant: true }]]);
});

test('scene_without_walk_resolves', async () => {
  const { stage } = setup({ walk: false });
  stage.configure(grove, [{ id: 'momo' }]);
  assert.equal(await stage.walkTo('momo'), undefined);
});

test('unknown_stop_resolves', async () => {
  const empty = createStage({ station: () => ({}), roundtable: () => ({}), show: () => {} });
  assert.equal(await empty.walkTo('nowhere'), undefined); // no active scene
  const { stage } = setup();
  stage.configure(friends, [{ id: 'a' }]);
  assert.equal(await stage.walkTo('nowhere'), undefined);
});

test('roundtable_focuses', () => {
  const src = readFileSync(new URL('../client/roundtable.ts', import.meta.url), 'utf8');
  assert.match(src, /walkTo\(id: string\): Promise<void> \{\s*this\.focus\(id\);\s*return Promise\.resolve\(\);/);
});

test('station_walk_cancels_and_resolves_unknown', () => {
  const src = readFileSync(new URL('../client/station.ts', import.meta.url), 'utf8');
  assert.match(src, /walkTo\(stop: string, options/);
  assert.match(src, /this\.autoWalk\?\.done\(\)/); // a new walk settles the running one
  assert.match(src, /if \(!to \|\| !this\.player\) return Promise\.resolve\(\)/);
});
