// The game as a tool environment: text in, text out. Talks to the game only through an injected client.
import { quote } from '../server/economy.mjs';
import { briefingText, statusLine, toolSpecs, usesNames } from './briefing.mjs';

const QUESTION_MAX = 280;
const EXPLANATION_MAX = 500;
const NOTE_MAX = 2000;
const CONFIDENCE = { low: 40, medium: 70, high: 95 };
const MAX_TALK_CALLS = 20;
const SWITCHES = { inspect: 'inspect_reasoning', talk: 'let_them_talk' };

// Two limits for ablations, both kept by the player, so the game and its content stay the same for every run:
// `off` hides tools ('inspect', 'talk') and `budget` caps the coins (null: no cap, as for people).
export function createEnv({ client, player, team = false, off = [], budget = null } = {}) {
  let text = {};
  const hidden = off.map((t) => SWITCHES[t]);
  const failed = new Set();

  // The game's view with the limits written into it, so the briefing, the tool list and the status line all follow them.
  function view() {
    const v = client.view;
    if (!v || (!off.length && budget === null)) return v;
    const economy = budget === null ? v.session?.economy : { ...v.session?.economy, budget };
    return { ...v, tools: { ...v.tools, ...Object.fromEntries(off.map((t) => [t, false])) }, session: v.session && { ...v.session, economy } };
  }
  const session = () => view()?.session;
  // Why the budget does not allow this tool, or null. Everyone must be asked once before a verdict, so those coins are kept.
  function tooDear(tool, character = null) {
    const s = session();
    if (budget === null || !s) return null;
    const unasked = characters().filter((c) => c.id !== character && !s.interviews?.[c.id]?.length).length;
    return quote(s.economy, [tool], unasked * s.economy.costs.ask).reason;
  }
  // The request itself failed, after the retries of the client. A refusal by the rules of the game has a 4xx status.
  const broken = (res) => res.status === 0 || res.status >= 500;
  const name = (id) => view()?.characters?.find((c) => c.id === id)?.name ?? id;
  const status = () => statusLine(view() || {}, text);
  const closed = () => session()?.status === 'closed';
  const refusal = (message) => (closed() ? finish(`Refused: ${message}`) : { text: `Refused: ${message}\n${status()}`.trimEnd(), done: false });
  const characters = () => view()?.characters || [];
  const listed = () => {
    const byName = usesNames(view());
    return characters().map((c) => (byName ? c.name : c.id)).join(', ');
  };
  // A character argument to its id: exact name, then trimmed case-insensitive name, then exact id.
  // A case with shared names shows ids, so only the id counts there. Null when nothing matches.
  function resolve(value) {
    if (typeof value !== 'string') return null;
    const list = characters();
    if (usesNames(view())) {
      const exact = list.find((c) => c.name === value);
      if (exact) return exact.id;
      const wanted = value.trim().toLowerCase();
      const loose = wanted && list.find((c) => c.name.trim().toLowerCase() === wanted);
      if (loose) return loose.id;
    }
    return list.find((c) => c.id === value)?.id ?? null;
  }
  const unknown = (value) => refusal(`unknown character "${typeof value === 'string' ? value : ''}". Use one of: ${listed()}.`);
  const failure = (res) => res.data?.error || `the game answered ${res.status}.`;

  // Roles keyed by character name or id, to roles keyed by id. `stray` is the first key that names nobody.
  function picks(roles) {
    const byId = {};
    let stray;
    for (const [key, role] of Object.entries(roles)) {
      const id = resolve(key);
      if (id) byId[id] = role;
      else stray ??= key;
    }
    return { byId, stray };
  }

  // What the player checks in a verdict before the game sees it. `why` names the problem (null when there is none),
  // `stray` is a key that names no character, and `byId` holds the roles keyed by character id.
  function verdictArgs({ roles, confidence } = {}) {
    if (typeof confidence !== 'string' || !Object.hasOwn(CONFIDENCE, confidence)) return { why: 'confidence must be low, medium or high.' };
    if (!roles || typeof roles !== 'object' || Array.isArray(roles)) return { why: 'roles must give a role for every character.' };
    const { byId, stray } = picks(roles);
    if (stray !== undefined) return { why: `unknown character "${stray}".`, stray };
    return { why: null, byId };
  }

  // The end of a game: the debrief, or just the summary when the game closed some other way.
  function finish(lead) {
    const debrief = view()?.debrief;
    const lines = lead ? [lead] : [];
    if (debrief?.title) lines.push(debrief.title);
    if (debrief?.summary) lines.push(debrief.summary);
    for (const f of debrief?.findings || []) {
      lines.push(`- ${f.character}: picked ${f.picked ?? 'nothing'}, truth ${f.role}. ${f.explanation || ''}`.trimEnd());
    }
    lines.push(status());
    return { text: lines.join('\n'), done: true };
  }

  const reply = (body) => (closed() ? finish(body) : { text: `${body}\n${status()}`, done: false });

  async function start(caseId) {
    const label = player === undefined ? {} : { player };
    const res = await client.act(team ? 'switch' : 'start', { caseId, ...label });
    if (res.status !== 200) throw new Error(`Could not start ${caseId}: ${failure(res)}`);
    const loaded = await client.get('/api/text');
    text = loaded.data?.text || {};
    if (budget !== null && budget < characters().length * session().economy.costs.ask) throw new Error(`A budget of ${budget} coins cannot ask every character once.`);
    // A case text may name a tool that this run hides, so the briefing says which ones are missing.
    return [briefingText(view(), text), ...hidden.map((name) => `${name} is not available in this game.`)].join('\n');
  }

  async function ask({ character: given, question }) {
    const character = resolve(given);
    if (!character) return unknown(given);
    if (typeof question !== 'string' || !question.trim()) return refusal('give a question.');
    if (question.length > QUESTION_MAX) {
      return { text: `Refused: a question has ${QUESTION_MAX} characters at most.`, done: false };
    }
    const dear = tooDear('ask', character);
    if (dear) return refusal(dear);
    const visit = await client.act('visit', { location: character });
    if (broken(visit)) failed.add(character);
    if (visit.status !== 200) return refusal(failure(visit));
    if (closed()) return finish();
    const res = await client.act('interview', { character, question });
    if (broken(res)) failed.add(character);
    if (res.status !== 200) return refusal(failure(res));
    const turns = session()?.interviews?.[character] || [];
    return reply(`${name(character)}: ${turns[turns.length - 1]?.answer ?? ''}`);
  }

  async function inspect({ character: given }) {
    const character = resolve(given);
    if (!character) return unknown(given);
    const dear = tooDear('inspect');
    if (dear) return refusal(dear);
    const res = await client.act('inspect', { character });
    if (res.status !== 200) return refusal(failure(res));
    const mine = (session()?.inspections || []).filter((i) => i.character === character);
    return reply(mine[mine.length - 1]?.reasoning ?? '');
  }

  async function talk() {
    // A round that broke off is already paid, so its other lines are free.
    const dear = session()?.chatter?.pending ? null : tooDear('continue');
    if (dear) return refusal(dear);
    const before = session()?.thread?.length ?? 0;
    let stopped = '';
    for (let i = 0; i < MAX_TALK_CALLS; i++) {
      const res = await client.act('continue');
      if (res.status !== 200) {
        if (i === 0) return refusal(failure(res));
        stopped = `Refused: ${failure(res)}`;
        break;
      }
      if (closed() || !session()?.chatter?.pending) break;
    }
    const fresh = (session()?.thread || []).slice(before);
    const lines = fresh.map((l) => `${name(l.character)}: ${l.text}`);
    if (stopped) lines.push(stopped);
    return reply(lines.join('\n'));
  }

  async function evidence({ id }) {
    if (typeof id !== 'string' || !(view()?.evidence || []).some((e) => e.id === id)) return refusal('choose one of the listed evidence ids.');
    const res = await client.act('visit', { location: `evidence:${id}` });
    if (res.status !== 200) return refusal(failure(res));
    const card = (session()?.evidence || []).find((e) => e.id === id);
    return reply(card ? `${card.title}\n${card.text}` : 'That evidence is not available.');
  }

  async function verdict({ roles, confidence, explanation }) {
    const checked = verdictArgs({ roles, confidence });
    if (checked.stray !== undefined) return unknown(checked.stray);
    if (checked.why) return refusal(checked.why);
    const extra = { roles: checked.byId, confidence: CONFIDENCE[confidence] };
    if (typeof explanation === 'string') extra.explanation = explanation.slice(0, EXPLANATION_MAX);
    const res = await client.act('verdict', extra);
    if (res.status !== 200) return refusal(failure(res));
    const v = session()?.verdict;
    return finish(`Verdict submitted. Score ${v?.score ?? '?'} of ${v?.total ?? '?'}.`);
  }

  const handlers = {
    ask,
    inspect_reasoning: inspect,
    let_them_talk: talk,
    read_evidence: evidence,
    submit_verdict: verdict,
  };

  async function call(toolName, args = {}) {
    const handler = Object.hasOwn(handlers, toolName) && !hidden.includes(toolName) ? handlers[toolName] : null;
    if (!handler) return { text: `Unknown tool: ${toolName}.`, done: false };
    try {
      return await handler(args || {});
    } catch (error) {
      return refusal(error?.message || 'the tool failed.');
    }
  }

  function result() {
    const v = view() || {};
    const s = v.session || {};
    return {
      sessionId: s.id ?? null,
      caseId: v.caseId ?? null,
      caseVersion: v.caseVersion ?? null,
      contentHash: v.contentHash ?? null,
      status: s.status ?? null,
      score: s.verdict?.score ?? null,
      total: s.verdict?.total ?? null,
      coins: s.economy?.spent ?? 0,
      revision: s.revision ?? null,
    };
  }

  // The characters that never answered because the request failed. The game takes no verdict without them.
  const silent = () => [...failed].filter((id) => !session()?.interviews?.[id]?.length).map(name);

  // The real roles, the submitted ones, and the role ids and counts the game demands. Null until the game has closed with a debrief.
  function ending() {
    const findings = view()?.debrief?.findings;
    if (!Array.isArray(findings) || !findings.length) return null;
    const submitted = session()?.verdict;
    return {
      truth: Object.fromEntries(findings.map((f) => [f.character, f.role])),
      picked: Object.fromEntries(findings.map((f) => [f.character, f.picked ?? null])),
      roleIds: (view()?.roles || []).map((r) => r.id),
      counts: Object.fromEntries((view()?.roles || []).filter((r) => typeof r.count === 'number').map((r) => [r.id, r.count])),
      confidence: Object.keys(CONFIDENCE).find((k) => CONFIDENCE[k] === submitted?.confidence) ?? null,
      explanation: submitted?.explanation ?? null,
    };
  }

  // The player's reasoning for the replay. Never throws; false when nothing was posted.
  async function note(noteText) {
    if (typeof noteText !== 'string' || !noteText.trim()) return false;
    try {
      const res = await client.act('note', { text: noteText.slice(0, NOTE_MAX) });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  return { start, tools: () => toolSpecs(view() || {}), call, note, result, silent, verdictArgs, ending };
}
