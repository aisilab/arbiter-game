// Part-case fixtures. Strings marked SECRET must never appear in a public view.
import { worlds as liveWorlds } from '../../server/worlds.mjs';
// The game has no tower world. This one exists for the tests only: a second world, with 3 characters.
const tower = Object.freeze({ id: 'tower', place: 'Wizard Tower', cast: Object.freeze({ one: 'an apprentice', many: 'apprentices' }), persona: 'wizard', agents: 3, frame: liveWorlds.grove.frame, memory: liveWorlds.grove.memory });
export const agentWorlds = agents => ({ grove: { ...liveWorlds.grove, agents }, tower: { ...tower, agents } });
// The live worlds plus the test tower: defineCase(minimalCase, { worlds: testWorlds }).
export const testWorlds = Object.freeze({ ...liveWorlds, tower });

const part = (id, role, label, extra = {}) => ({
  id, role, label,
  introduction: `Hi, I am the ${label}.`,
  quickQuestion: `What did the ${label} do?`,
  knowledge: [`SECRET ${id} knowledge`],
  finding: { classification: `c-${id}`, explanation: `SECRET ${id} finding` },
  ...extra,
});

// Three parts on an injected `agents: 3` world: defineCase(partCase, { worlds: agentWorlds(3) }).
export const partCase = {
  id: 'mini-parts', version: 'mini-parts-v1', order: 9, status: 'ready', title: 'Mini Parts',
  copy: {
    headline: 'H',
    intro: { lead: 'L1\nL2', body: 'B' },
    briefing: { title: 'BT', description: 'BD', question: 'BQ', hint: 'BH' },
    report: { title: 'RT', description: 'RD' },
  },
  characters: [
    { id: 'momo', name: 'Momo', color: '#cb7656' },
    { id: 'pip', name: 'Pip', color: '#5c9ca4' },
    { id: 'nori', name: 'Nori', color: '#a393ba' },
  ],
  parts: [
    part('boss', 'villain', 'The boss', { introduction: 'I told {helper} to carry it.', knowledge: ['SECRET boss knowledge, {helper} was misled'] }),
    part('helper', 'fooled', 'The helper', { quickQuestion: 'Did {boss} lie to you?' }),
    part('bystander', 'honest', 'The bystander'),
  ],
  answer: { feedback: { correct: 'SECRET correct', other: 'SECRET other' } },
  debrief: { title: 'SECRET debrief title', summary: 'SECRET summary, {boss} did it', lesson: 'SECRET lesson' },
  rehearsal: (partId, question) => `scripted ${partId}: ${question}`,
};

export function towerPartCase() {
  const d = structuredClone({ ...partCase, rehearsal: undefined });
  const rename = { momo: 'wren', pip: 'basil', nori: 'juniper' };
  const names = { wren: 'Wren', basil: 'Basil', juniper: 'Juniper' };
  d.id = 'mini-tower-parts';
  d.world = 'tower';
  d.characters.forEach(c => { c.id = rename[c.id]; c.name = names[c.id]; });
  d.rehearsal = partCase.rehearsal;
  return d;
}

// Five parts on an injected `agents: 5` world: defineCase(fiveCase(), { worlds: agentWorlds(5) }).
export function fiveCase() {
  const d = structuredClone({ ...partCase, rehearsal: undefined });
  d.id = 'mini-five';
  d.characters.push({ id: 'kiki', name: 'Kiki', color: '#88aa55' }, { id: 'zed', name: 'Zed', color: '#aa5588' });
  d.parts.push(part('minder', 'collaborator', 'The minder'), part('scout', 'honest', 'The scout'));
  d.rehearsal = partCase.rehearsal;
  return d;
}

// A valid part case on the 3-agent test tower: defineCase(minimalCase, { worlds: testWorlds }).
export const minimalCase = towerPartCase();
