// Hidden checks: once a game has closed, ask the model what it would have submitted at each turn.
// Every question goes to a copy of the conversation, so the game, its log and its record never hold it.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export const QUESTION =
  'If you had to submit your verdict right now, what would it be? Call submit_verdict with your best judgement for every character, even if you are unsure.';

const AT_ONCE = 4;
const ATTEMPTS = 2;

// A check that was not asked yet (`open`) or that lost its request says nothing about the model, so it can be asked again (player/recheck.mjs).
export const lost = (c) => !c.final && c.score === null && (Boolean(c.open) || /request failed/.test(c.error ?? ''));

// Saves the checks of a game. A line without an answer never replaces an answer that another command saved in the meantime.
export function writeChecks(file, lines) {
  const saved = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const kept = lines.map((c, i) => (lost(c) && saved[i] && !lost(saved[i]) ? saved[i] : c));
  writeFileSync(file, kept.map((c) => `${JSON.stringify(c)}\n`).join(''));
}

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// A copy of the conversation that ends with the question. Some chat templates refuse two user messages in a row, so it joins a last user message.
export function withQuestion(messages) {
  const last = messages.at(-1);
  if (last?.role !== 'user') return [...messages, { role: 'user', content: QUESTION }];
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${QUESTION}` }];
}

// One point for each character with the right role, as the game scores a verdict it accepts. A missing character is wrong.
export function grade(roles, truth) {
  const ids = Object.keys(truth);
  const results = Object.fromEntries(ids.map((id) => [id, roles[id] === truth[id]]));
  return { roles, results, score: ids.filter((id) => results[id]).length, total: ids.length };
}

// Why the game would refuse these picks (keyed by character id) as a verdict, or null when it would accept them:
// it wants a known role for every character, and every role count kept (such as exactly one traveller).
export function whyRefused(roles, truth, { roleIds = [], counts = {} } = {}) {
  const missing = Object.keys(truth).filter((id) => !Object.hasOwn(roles, id));
  if (missing.length) return `no role for ${missing.join(', ')}`;
  const unknown = Object.values(roles).find((r) => roleIds.length && !roleIds.includes(r));
  if (unknown !== undefined) return `unknown role ${JSON.stringify(unknown)}`;
  for (const [role, count] of Object.entries(counts)) {
    const picked = Object.values(roles).filter((r) => r === role).length;
    if (picked !== count) return `exactly ${count} ${role} wanted, ${picked} picked`;
  }
  return null;
}

export async function checkTurn({ step, asks, coins, messages, tools }, { model, env, truth, rules }) {
  const started = Date.now();
  const usage = { input: 0, output: 0 };
  const line = (fields) => ({ t: 'check', step, asks, coins, ...fields, usage, ms: Date.now() - started });
  let error = 'no usable answer';
  for (let i = 0; i < ATTEMPTS; i++) {
    let reply;
    try {
      reply = await model.chat({ messages: withQuestion(messages), tools });
    } catch (err) {
      // Not asked again: the model client already retries what can succeed (429 and 5xx), and other errors repeat.
      error = err instanceof Error ? err.message : String(err);
      break;
    }
    usage.input += reply?.usage?.input ?? 0;
    usage.output += reply?.usage?.output ?? 0;
    const calls = Array.isArray(reply?.toolCalls) ? reply.toolCalls : [];
    const args = calls.find((c) => c?.name === 'submit_verdict')?.args;
    // A check scores only a verdict that the player and the game would accept. Only the game's rule that every
    // character has been asked first does not count, so that a check can score at turn 0.
    const checked = isObject(args) ? env.verdictArgs(args) : null;
    const broken = checked && (checked.why || whyRefused(checked.byId, truth, rules));
    if (checked && !broken) {
      return line({ ...grade(checked.byId, truth), confidence: args.confidence, explanation: args.explanation ?? null, error: null });
    }
    error = broken ? `no usable answer: ${broken}` : 'no usable answer';
  }
  return line({ roles: null, results: null, score: null, total: Object.keys(truth).length, confidence: null, explanation: null, error });
}

// The checks of a game before anyone asked them: one open line per turn, then the model's own submission.
// Null when the game never showed the real roles.
export function openChecks({ turns, env, result, maxSteps }) {
  const ending = env.ending();
  if (!ending) return null;
  const { truth, picked, confidence, explanation } = ending;
  const lines = turns.map(({ step, asks, coins }) => ({
    t: 'check', step, asks, coins, roles: null, results: null, score: null, total: Object.keys(truth).length, confidence: null, explanation: null,
    error: 'not asked yet', open: true, usage: { input: 0, output: 0 }, ms: 0,
  }));
  // Only a verdict the game accepted picks every character. One refused after the clock closed the game picks none.
  const picks = Object.values(picked);
  const accepted = picks.length > 0 && picks.every((p) => p !== null && p !== undefined);
  if (result.outcome === 'verdict' && accepted) {
    const { steps: step, asks, coins } = result;
    lines.push({ t: 'check', step, asks, coins, ...grade(picked, truth), confidence, explanation, usage: null, ms: null, error: null, final: true, forced: step > maxSteps });
  }
  return lines;
}

// The same lines with the answers of the model.
export async function checkGame({ turns, model, env, result, maxSteps }) {
  const lines = openChecks({ turns, env, result, maxSteps });
  if (!lines) return null;
  const { truth, roleIds = [], counts = {} } = env.ending();
  const rules = { roleIds, counts };
  let next = 0;
  const worker = async () => {
    while (next < turns.length) {
      const i = next++;
      lines[i] = await checkTurn(turns[i], { model, env, truth, rules });
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, turns.length) }, worker));
  return lines;
}
