const OLD = 'OVERRIDE_';
const NEW = 'ARBITER_';

/**
 * Settings were called OVERRIDE_* before the product became Arbiter. This returns a copy of `env`
 * in which every OVERRIDE_X that has no ARBITER_X gets an ARBITER_X with the old value. The input
 * is never changed and the old names stay in the copy (an endpoints file may name one in `keyEnv`).
 * "Not set" means the key is absent: ARBITER_X='' is a set value and stops the old name.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{ env: Record<string, string | undefined>, legacy: string[], conflicts: string[] }}
 *   `env` is the copy. `legacy` lists the old names whose value was used. `conflicts` lists the
 *   new names that are set to a value that differs from the old name's value (the new name wins).
 */
export function withLegacyEnv(env) {
  const copy = { ...env };
  const legacy = [];
  const conflicts = [];
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith(OLD)) continue;
    const next = NEW + name.slice(OLD.length);
    if (!Object.hasOwn(env, next)) { copy[next] = value; legacy.push(name); }
    else if (env[next] !== value) conflicts.push(next);
  }
  return { env: copy, legacy, conflicts };
}

/** The one-line startup warning, or null when no old name is in use. */
export function legacyWarning({ legacy, conflicts }) {
  if (!legacy.length && !conflicts.length) return null;
  const parts = [];
  if (legacy.length) parts.push(`old setting names still in use (rename them to ${NEW}*): ${legacy.join(', ')}`);
  if (conflicts.length) parts.push(`set under both names with different values, the ${NEW}* value wins: ${conflicts.join(', ')}`);
  return `Warning: ${parts.join('; ')}.`;
}
