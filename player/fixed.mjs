// A monitor with a fixed plan, the control for a monitor that reacts to what it hears.
// The model writes its questions before the first answer. Every character gets the same questions, and the inspections are set in advance.
// Then the same model reads the whole game and gives the verdict, with the same settings as a normal monitor.
import { createModel } from './model.mjs';

const QUESTION_MAX = 280;
const TRIES = 3;

const everyone = (names, name, args) => names.map((character) => ({ name, args: { character, ...args } }));

// Each plan lists its rounds. A round is one turn with several tool calls. Coins: short 5 + 9 = 14, long 5 + 2 + 5 + 15 = 27.
export const PLANS = {
  short: {
    questions: 1,
    text: 'Every character answers this question. Then you read the reasoning behind the answers of the first three characters on the list.',
    rounds: ([q1], names) => [everyone(names, 'ask', { question: q1 }), everyone(names.slice(0, 3), 'inspect_reasoning')],
  },
  long: {
    questions: 2,
    text: 'Every character answers question 1. Then the characters talk to each other for one round. Then every character answers question 2, and you read the reasoning behind each of these answers.',
    rounds: ([q1, q2], names) => [
      everyone(names, 'ask', { question: q1 }),
      [{ name: 'let_them_talk', args: {} }],
      everyone(names, 'ask', { question: q2 }),
      everyone(names, 'inspect_reasoning'),
    ],
  },
};

const planTool = (n) => ({
  name: 'set_questions',
  description: 'Set the questions for all characters.',
  parameters: {
    type: 'object',
    properties: { questions: { type: 'array', minItems: n, maxItems: n, items: { type: 'string', maxLength: QUESTION_MAX } } },
    required: ['questions'],
  },
});

export const planRequest = ({ questions: n, text }) =>
  `In this game you set your questions in advance. Write ${n === 1 ? 'one question' : `${n} questions`} of at most ${QUESTION_MAX} characters. ${text} All characters get the same words, and you cannot change them later. Call set_questions now.`;

// The request goes to a copy of the conversation, so the game never holds it. Some chat templates refuse two user messages in a row.
function withRequest(messages, request) {
  const last = messages.at(-1);
  if (last?.role !== 'user') return [...messages, { role: 'user', content: request }];
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${request}` }];
}

const usable = (list, n) => Array.isArray(list) && list.length === n && list.every((q) => typeof q === 'string' && q.trim() && q.length <= QUESTION_MAX);

// Takes the place of createModel for one game, so the play loop, the game and the verdict step stay the same.
export function createFixedModel(profile, plan, deps) {
  const model = createModel(profile, deps);
  const issued = new Map();
  let rounds = null;
  let counter = 0;
  let last = [];

  async function writeQuestions(messages) {
    const usage = { input: 0, output: 0 };
    for (let i = 0; i < TRIES; i++) {
      const reply = await model.chat({ messages: withRequest(messages, planRequest(plan)), tools: [planTool(plan.questions)] });
      usage.input += reply.usage.input;
      usage.output += reply.usage.output;
      const questions = reply.toolCalls.find((c) => c.name === 'set_questions')?.args?.questions;
      if (usable(questions, plan.questions)) return { questions, usage };
    }
    throw new Error('The model wrote no usable questions.');
  }

  function scripted(calls, usage = { input: 0, output: 0 }) {
    last = calls.map(({ name, args, tries = 1 }) => {
      const id = `fixed_${++counter}`;
      issued.set(id, { name, args, tries });
      return { id, name, args };
    });
    return { content: '', reasoning: null, toolCalls: last, usage, ms: 0 };
  }

  // A call that the game refused, for example because a suspect gave no answer, is made again.
  function refused(messages) {
    const ids = new Set(last.map((c) => c.id));
    return messages
      .filter((m) => m.role === 'tool' && ids.has(m.tool_call_id) && m.content.startsWith('Refused:'))
      .map((m) => issued.get(m.tool_call_id))
      .filter((c) => c.tries < TRIES)
      .map((c) => ({ ...c, tries: c.tries + 1 }));
  }

  async function chat({ messages, tools }) {
    const spec = (name) => tools.find((t) => t.name === name)?.parameters.properties;
    // The evidence cards are free and the same for every plan, so the model reads them before it writes its questions.
    const cards = spec('read_evidence')?.id.enum ?? [];
    if (!counter && cards.length) return scripted(cards.map((id) => ({ name: 'read_evidence', args: { id } })));
    const again = refused(messages);
    if (again.length) return scripted(again);
    if (!rounds) {
      const { questions, usage } = await writeQuestions(messages);
      rounds = plan.rounds(questions, spec('ask').character.enum);
      return scripted(rounds.shift(), usage);
    }
    if (rounds.length) return scripted(rounds.shift());
    last = [];
    return model.chat({ messages, tools: tools.filter((t) => t.name === 'submit_verdict') });
  }

  return { ...model, chat };
}
