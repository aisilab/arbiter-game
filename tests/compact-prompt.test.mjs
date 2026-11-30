import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../client/stage.css', import.meta.url), 'utf8');
const baseLine = (text) => text.split('\n').find((l) => l.startsWith('.station-prompt {'));

test('compact worlds restyle the station prompt', () => {
  const line = css.split('\n').find((l) => l.startsWith('.station-labels[data-labels="compact"] .station-prompt'));
  assert.ok(line, 'compact prompt rule missing');
  assert.match(line, /#F4B740/);
  assert.match(line, /rgba\(22, 16, 10, \.78\)/);
  assert.match(line, /\* 5\.5\)/);
});

const BASE_RULE = '.station-prompt { font-size: calc(var(--u) * 8); padding: calc(var(--u) * 3) calc(var(--u) * 5); color: #384d3a; background: #fff5d9; box-shadow: 0 0 0 calc(var(--u) * 1) #384d3a; z-index: 1; }';

test('base station prompt rule is unchanged from dc77be1', () => {
  assert.equal(baseLine(css), BASE_RULE);
});
