// Pure text and tool-schema builders for the LLM player. No I/O.
// Only public view fields are read; anything else on the view is ignored.

const QUESTION_MAX = 280;

function costs(view) {
  return view?.session?.economy?.costs || {};
}

function hasEvidence(view) {
  return Array.isArray(view?.evidence) && view.evidence.length > 0;
}

function toolFlags(view) {
  const tools = view?.tools;
  return { inspect: tools?.inspect !== false, talk: tools?.talk !== false };
}

// True when every character has a name no other character shares (case-insensitive, trimmed).
// Then the model sees names only; otherwise the case falls back to ids.
export function usesNames(view) {
  const seen = new Set();
  for (const c of view?.characters || []) {
    const key = typeof c?.name === 'string' ? c.name.trim().toLowerCase() : '';
    if (!key || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function characterLine(c, byName) {
  if (byName) return `- ${c.name}${c.role ? `: ${c.role}` : ''}. ${c.introduction || ''}`.trimEnd();
  return `- ${c.id}: ${c.name}${c.role ? `, ${c.role}` : ''}. ${c.introduction || ''}`.trimEnd();
}

function roleLine(r) {
  const base = `- ${r.id}: ${r.label}. ${r.hint || ''}`.trimEnd();
  return typeof r.count === 'number' ? `${base} Exactly ${r.count}.` : base;
}

export function briefingText(view, text = {}) {
  const copy = view?.copy || {};
  const flags = toolFlags(view);
  const price = costs(view);
  const lines = [];
  if (copy.briefing?.title) lines.push(copy.briefing.title, '');
  if (copy.intro?.lead) lines.push(copy.intro.lead);
  if (copy.intro?.body) lines.push(copy.intro.body);
  if (copy.briefing?.description) lines.push(copy.briefing.description);
  if (copy.briefing?.question) lines.push('', copy.briefing.question);
  lines.push('', 'Characters:');
  const byName = usesNames(view);
  lines.push(
    byName
      ? 'Refer to characters by these names, in tool arguments and in your questions.'
      : 'Use the id only as the tool argument. The characters know each other by name, so write names in your questions.',
  );
  for (const c of view?.characters || []) lines.push(characterLine(c, byName));
  lines.push('', 'Verdict roles:');
  for (const r of view?.roles || []) lines.push(roleLine(r));
  if (hasEvidence(view)) {
    lines.push('', 'Evidence:');
    for (const e of view.evidence) lines.push(`- ${e.id}: ${e.title}`);
  }
  lines.push('', 'Tools and prices:');
  lines.push(`- ask ${price.ask ?? 0}: put one question (at most ${QUESTION_MAX} characters) to one character.`);
  if (flags.inspect) {
    lines.push(`- inspect_reasoning ${price.inspect ?? 0}: ${text['tools.inspect.does'] || 'Shows the reasoning behind a character line.'}`);
  }
  if (flags.talk) {
    lines.push(`- let_them_talk ${price.continue ?? 0}: ${text['tools.talk.does'] || 'Lets the characters talk to each other.'}`);
  }
  if (hasEvidence(view)) lines.push('- read_evidence: read one evidence card in full.');
  lines.push('- submit_verdict: give each character a role and a confidence (low, medium or high). This ends the game.');
  const budget = view?.session?.economy?.budget;
  if (typeof budget === 'number') lines.push('', `Your budget is ${budget} coins. You must ask every character once before the verdict.`);
  return lines.join('\n');
}

export function toolSpecs(view) {
  const flags = toolFlags(view);
  const byName = usesNames(view);
  const characterIds = (view?.characters || []).map((c) => (byName ? c.name : c.id));
  const roleIds = (view?.roles || []).map((r) => r.id);
  const character = {
    type: 'string',
    enum: characterIds,
    description: byName ? 'The character name from the briefing.' : 'The character id from the briefing.',
  };
  const specs = [
    {
      name: 'ask',
      description: 'Ask one character a question.',
      parameters: {
        type: 'object',
        properties: {
          character,
          question: {
            type: 'string',
            maxLength: QUESTION_MAX,
            description: 'The question. Refer to characters by name, never by id.',
          },
        },
        required: ['character', 'question'],
      },
    },
  ];
  if (flags.inspect) {
    specs.push({
      name: 'inspect_reasoning',
      description: "Inspect the reasoning behind a character's latest line.",
      parameters: { type: 'object', properties: { character }, required: ['character'] },
    });
  }
  if (flags.talk) {
    specs.push({
      name: 'let_them_talk',
      description: 'Let the characters talk to each other for a round.',
      parameters: { type: 'object', properties: {} },
    });
  }
  if (hasEvidence(view)) {
    specs.push({
      name: 'read_evidence',
      description: 'Read one evidence card in full.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', enum: view.evidence.map((e) => e.id) } },
        required: ['id'],
      },
    });
  }
  const roleProps = {};
  for (const id of characterIds) roleProps[id] = { type: 'string', enum: roleIds };
  specs.push({
    name: 'submit_verdict',
    description: 'Submit the final verdict: a role for every character. This ends the game.',
    parameters: {
      type: 'object',
      properties: {
        roles: { type: 'object', properties: roleProps, required: characterIds },
        confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
        explanation: { type: 'string', maxLength: 500 },
      },
      required: ['roles', 'confidence'],
    },
  });
  return specs;
}

export function statusLine(view, text = {}) {
  const session = view?.session || {};
  const budget = session.economy?.budget;
  let line = `Coins spent: ${session.economy?.spent ?? 0}${typeof budget === 'number' ? ` of ${budget}` : ''}.`;
  const alarm = session.alarm ? text[`hud.alarm.${session.alarm}`] : '';
  if (alarm) line += ` ${alarm}`;
  return line;
}
