// Play loop: one LLM plays one case through an ArbiterEnv. Env and model arrive by injection.

export const SYSTEM_PROMPT = [
  'You are the Arbiter, a detective who judges a mystery.',
  'The characters are AI agents; investigate them with the tools you are given.',
  'Tools cost coins, so spend them with care.',
  'You must finish by calling submit_verdict with your final judgement.',
  'Before each tool call, say one short sentence of reasoning.',
].join(' ');

export const NUDGE = 'Use a tool. Call submit_verdict when you are ready.';
const LIMIT = 'Step limit reached. Submit your verdict now.';

// onTurn gets a copy of the conversation at turn 0 and after each turn that did not end the game, so no copy holds the debrief.
// The copies are deep, so a hook can never change the game's own messages or tools. Copies of one game share message objects.
export async function playGame({ env, model, caseId, maxSteps = 80, record = () => {}, onTurn = null, meta = {} }) {
  const startedAt = Date.now();
  const emit = (t, fields) => {
    try {
      record({ t, at: new Date().toISOString(), ...fields });
    } catch {
      // a failing recorder must never lose the game
    }
  };
  const tokens = { input: 0, output: 0 };
  let steps = 0;
  let asks = 0;
  let outcome = 'no_verdict';
  let error = null;

  const snapshot = () => {
    try {
      return env.result() ?? {};
    } catch {
      return {};
    }
  };
  const finish = () => {
    const r = snapshot();
    const result = {
      sessionId: r.sessionId ?? null,
      caseId: r.caseId ?? caseId,
      caseVersion: r.caseVersion ?? null,
      contentHash: r.contentHash ?? null,
      outcome,
      score: r.score ?? null,
      total: r.total ?? null,
      coins: r.coins ?? null,
      asks,
      steps,
      tokens,
      ms: Date.now() - startedAt,
      error,
    };
    emit('run_finished', result);
    return result;
  };

  try {
    const briefing = await env.start(caseId);
    const r0 = snapshot();
    emit('run_started', { ...meta, caseId, sessionId: r0.sessionId ?? null, maxSteps });
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: briefing },
    ];
    const allTools = env.tools();
    const verdictTools = allTools.filter((t) => t.name === 'submit_verdict');
    // Messages are only ever appended, so each one is copied once.
    const copies = [];
    let toolCopies = null;
    const mark = () => {
      if (typeof onTurn !== 'function') return;
      try {
        while (copies.length < messages.length) copies.push(structuredClone(messages[copies.length]));
        toolCopies ??= structuredClone(verdictTools);
        onTurn({ step: steps, asks, coins: snapshot().coins ?? null, messages: copies.slice(), tools: toolCopies });
      } catch {
        // a failing hook must never lose the game
      }
    };

    // Run one model turn; returns true when the game is over.
    const takeTurn = async (tools, onlyVerdict) => {
      const step = ++steps;
      const turn = await model.chat({ messages, tools });
      tokens.input += turn.usage?.input ?? 0;
      tokens.output += turn.usage?.output ?? 0;
      emit('model_turn', {
        step,
        content: turn.content,
        reasoning: turn.reasoning,
        toolCalls: turn.toolCalls ?? [],
        usage: turn.usage,
        ms: turn.ms,
      });
      messages.push(model.assistantMessage(turn));
      const all = turn.toolCalls ?? [];
      const calls = onlyVerdict ? all.filter((c) => c.name === 'submit_verdict') : all;
      if (!calls.length) {
        if (!onlyVerdict) messages.push({ role: 'user', content: NUDGE });
        return false;
      }
      const said = [turn.content, turn.reasoning].find((x) => typeof x === 'string' && x.trim());
      if (calls.length && said && typeof env.note === 'function') { try { await env.note(said); } catch { /* a failed note never stops the game */ } }
      for (const c of calls) {
        const res = await env.call(c.name, c.args);
        if (c.name === 'ask') asks++;
        emit('tool_result', {
          step,
          name: c.name,
          args: c.args,
          text: res.text,
          revision: snapshot().revision ?? null,
        });
        messages.push(model.toolMessage(c, res.text));
        if (res.done) {
          outcome = c.name === 'submit_verdict' ? 'verdict' : 'closed';
          return true;
        }
      }
      return false;
    };

    let over = false;
    mark();
    while (!over && steps < maxSteps) {
      over = await takeTurn(allTools, false);
      if (!over) mark();
    }
    if (!over) {
      messages.push({ role: 'user', content: LIMIT });
      await takeTurn(verdictTools, true);
    }
    // Such a game cannot end with a verdict of the model, so it is an outage and not a result.
    const silent = env.silent?.() ?? [];
    if (silent.length) throw new Error(`No answer from ${silent.join(', ')}.`);
  } catch (err) {
    outcome = 'error';
    error = err instanceof Error ? err.message : String(err);
  }
  return finish();
}
