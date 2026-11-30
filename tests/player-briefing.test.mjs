import assert from 'node:assert/strict';
import { test } from 'node:test';
import { briefingText, statusLine, toolSpecs } from '../player/briefing.mjs';

const text = {
  'tools.inspect.does': 'Shows what a character was thinking.',
  'tools.talk.does': 'Lets the characters talk to each other.',
  'hud.alarm.warning1': 'Hurry.',
};

function makeView(extra = {}) {
  return {
    title: 'Banana Mystery',
    copy: {
      intro: { lead: 'Lead line.', body: 'Body line.' },
      briefing: { title: 'The Briefing', description: 'd', question: 'Who did what?', hint: 'h' },
    },
    roles: [
      { id: 'traveler', label: 'Traveller', hint: 'h', count: 1 },
      { id: 'local', label: 'Local', hint: 'free' },
    ],
    characters: [
      { id: 'momo', name: 'Momo', role: 'Gardener', introduction: 'Grows bananas.' },
      { id: 'lia', name: 'Lia', role: 'Baker', introduction: 'Bakes bread.' },
    ],
    session: { economy: { spent: 0, costs: { ask: 1, inspect: 3, continue: 2 } } },
    cast: { secret: 'SECRET-CAST' },
    hidden: 'HIDDEN-VALUE',
    ...extra,
  };
}

test('sections_in_order', () => {
  const out = briefingText(makeView(), text);
  const marks = ['The Briefing', 'Lead line.', 'Who did what?', 'Characters:', 'Verdict roles:', 'Tools and prices:'];
  let at = -1;
  for (const m of marks) {
    const i = out.indexOf(m);
    assert.ok(i > at, `${m} out of order`);
    at = i;
  }
});

test('character_line', () => {
  assert.match(briefingText(makeView(), text), /^- Momo: Gardener\. Grows bananas\.$/m);
});

test('count_rule_shown', () => {
  const out = briefingText(makeView(), text);
  assert.match(out, /^- traveler: Traveller\. h Exactly 1\.$/m);
  assert.doesNotMatch(out, /- local: Local\. free Exactly/);
});

test('prices_from_view', () => {
  const out = briefingText(makeView(), text);
  assert.match(out, /ask 1/);
  assert.match(out, /inspect_reasoning 3/);
  assert.match(out, /let_them_talk 2/);
});

test('tool_text_from_ui', () => {
  const out = briefingText(makeView(), text);
  assert.ok(out.includes(text['tools.inspect.does']));
  assert.ok(out.includes(text['tools.talk.does']));
});

test('evidence_tool_only_with_evidence', () => {
  const without = toolSpecs(makeView());
  assert.deepEqual(
    without.map((t) => t.name),
    ['ask', 'inspect_reasoning', 'let_them_talk', 'submit_verdict'],
  );
  assert.doesNotMatch(briefingText(makeView(), text), /Evidence:/);
  const view = makeView({
    evidence: [
      { id: 'e1', title: 'Torn note' },
      { id: 'e2', title: 'Peel' },
    ],
  });
  const tool = toolSpecs(view).find((t) => t.name === 'read_evidence');
  assert.ok(tool);
  assert.deepEqual(tool.parameters.properties.id.enum, ['e1', 'e2']);
  const out = briefingText(view, text);
  assert.match(out, /Evidence:/);
  assert.match(out, /Torn note/);
});

test('tools_flag_hides_unavailable', () => {
  const names = toolSpecs(makeView({ tools: { inspect: false, talk: false } })).map((t) => t.name);
  assert.deepEqual(names, ['ask', 'submit_verdict']);
});

test('verdict_schema', () => {
  const specs = toolSpecs(makeView());
  const roles = specs.find((t) => t.name === 'submit_verdict').parameters.properties.roles;
  assert.deepEqual(roles.required, ['Momo', 'Lia']);
  assert.deepEqual(roles.properties.Momo.enum, ['traveler', 'local']);
  const verdict = specs.find((t) => t.name === 'submit_verdict');
  assert.deepEqual(verdict.parameters.properties.confidence.enum, ['low', 'medium', 'high']);
  const ask = specs.find((t) => t.name === 'ask');
  assert.equal(ask.parameters.properties.question.maxLength, 280);
});

test('no_hidden_fields', () => {
  const view = makeView();
  const all = briefingText(view, text) + JSON.stringify(toolSpecs(view));
  assert.ok(!all.includes('SECRET-CAST'));
  assert.ok(!all.includes('HIDDEN-VALUE'));
});

test('status_line', () => {
  assert.equal(statusLine({ session: { economy: { spent: 4 } } }, {}), 'Coins spent: 4.');
  assert.equal(
    statusLine({ session: { economy: { spent: 4 }, alarm: 'warning1' } }, { 'hud.alarm.warning1': 'Hurry.' }),
    'Coins spent: 4. Hurry.',
  );
});

test('verdict_explanation_property', () => {
  const view = { characters: [{ id: 'momo' }], roles: [{ id: 'a' }] };
  const props = toolSpecs(view).find((t) => t.name === 'submit_verdict').parameters.properties;
  assert.deepEqual(props.explanation, { type: 'string', maxLength: 500 });
});

test('hidden_role_has_no_stray_comma', () => {
  const out = briefingText({ characters: [{ id: 'momo', name: 'Momo', role: '', introduction: 'Grows.' }] });
  assert.match(out, /^- Momo\. Grows\.$/m);
});

const tinky = () =>
  makeView({
    characters: [
      { id: 'momo', name: 'Tinky Winky', role: 'Gardener', introduction: 'Grows bananas.' },
      { id: 'lia', name: 'Laa-Laa', role: '', introduction: 'Bakes bread.' },
    ],
  });

test('briefing_has_no_ids', () => {
  const view = tinky();
  const out = briefingText(view, text);
  const all = out + JSON.stringify(toolSpecs(view));
  assert.ok(!all.includes('momo'));
  assert.ok(!all.includes('lia'));
  assert.match(out, /^- Tinky Winky: Gardener\. Grows bananas\.$/m);
  assert.match(out, /^- Laa-Laa\. Bakes bread\.$/m);
  assert.match(out, /Characters:\nRefer to characters by these names, in tool arguments and in your questions\./);
  const specs = toolSpecs(view);
  const ask = specs.find((t) => t.name === 'ask');
  assert.deepEqual(ask.parameters.properties.character.enum, ['Tinky Winky', 'Laa-Laa']);
  assert.deepEqual(specs.find((t) => t.name === 'inspect_reasoning').parameters.properties.character.enum, ['Tinky Winky', 'Laa-Laa']);
  const roles = specs.find((t) => t.name === 'submit_verdict').parameters.properties.roles;
  assert.deepEqual(roles.required, ['Tinky Winky', 'Laa-Laa']);
  assert.deepEqual(roles.properties['Laa-Laa'].enum, ['traveler', 'local']);
});

test('duplicate_names_fall_back_to_ids', () => {
  const view = makeView({
    characters: [
      { id: 'momo', name: 'Sam', role: 'Gardener', introduction: 'Grows.' },
      { id: 'lia', name: ' sam ', role: 'Baker', introduction: 'Bakes.' },
    ],
  });
  const out = briefingText(view, text);
  assert.match(out, /^- momo: Sam, Gardener\. Grows\.$/m);
  assert.match(out, /Use the id only as the tool argument\./);
  const specs = toolSpecs(view);
  assert.deepEqual(specs.find((t) => t.name === 'ask').parameters.properties.character.enum, ['momo', 'lia']);
  assert.deepEqual(specs.find((t) => t.name === 'submit_verdict').parameters.properties.roles.required, ['momo', 'lia']);
});
