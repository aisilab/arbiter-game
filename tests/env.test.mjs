import test from 'node:test';
import assert from 'node:assert/strict';
import { withLegacyEnv, legacyWarning } from '../server/env.mjs';

test('env_old_name_works', () => {
  const { env, legacy, conflicts } = withLegacyEnv({ OVERRIDE_DATA_DIR: '/old', PORT: '1' });
  assert.equal(env.ARBITER_DATA_DIR, '/old');
  assert.equal(env.OVERRIDE_DATA_DIR, '/old', 'the old name stays in the copy');
  assert.equal(env.PORT, '1');
  assert.deepEqual(legacy, ['OVERRIDE_DATA_DIR']);
  assert.deepEqual(conflicts, []);
});

test('env_new_name_has_priority_and_input_is_not_changed', () => {
  const input = { OVERRIDE_ENV: 'old', ARBITER_ENV: 'new' };
  const { env, legacy } = withLegacyEnv(input);
  assert.equal(env.ARBITER_ENV, 'new');
  assert.deepEqual(legacy, []);
  const only = { OVERRIDE_ENV: 'old' };
  withLegacyEnv(only);
  assert.deepEqual(only, { OVERRIDE_ENV: 'old' });
});

test('env_warning_lists_the_old_names', () => {
  const warning = legacyWarning(withLegacyEnv({ OVERRIDE_SECRET: 's', OVERRIDE_ENV: 'live', ARBITER_PORT: '1' }));
  assert.match(warning, /OVERRIDE_SECRET/);
  assert.match(warning, /OVERRIDE_ENV/);
  assert.equal(warning.includes('\n'), false, 'one line');
  assert.equal(legacyWarning(withLegacyEnv({ ARBITER_ENV: 'x' })), null);
});

test('env_empty_new_name_stops_the_old_name', () => {
  const { env, legacy } = withLegacyEnv({ ARBITER_ACCESS_CODE: '', OVERRIDE_ACCESS_CODE: 'old' });
  assert.equal(env.ARBITER_ACCESS_CODE, '');
  assert.deepEqual(legacy, []);
});

test('env_different_values_give_a_warning', () => {
  const mapped = withLegacyEnv({ ARBITER_ENV: 'new', OVERRIDE_ENV: 'old', ARBITER_SECRET: 's', OVERRIDE_SECRET: 's' });
  assert.deepEqual(mapped.conflicts, ['ARBITER_ENV']);
  assert.match(legacyWarning(mapped), /ARBITER_ENV/);
  assert.doesNotMatch(legacyWarning(mapped), /ARBITER_SECRET/);
});
