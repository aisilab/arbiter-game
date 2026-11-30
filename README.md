# Arbiter

Arbiter is a short detective game. An LLM plays the characters. You ask the characters questions. Then you give a verdict for each character.

A person can play the game in a browser. An agent (an LLM) can play the game with the same tools.

## Install

You need Node.js 22.6 or newer.

```sh
npm ci
cp .env.example .env
```

Write the model endpoint in `.env`. The endpoint must be OpenAI-compatible.

```dotenv
ARBITER_LLM_BASE_URL=https://ai.cloud.sdu.dk/v1
ARBITER_LLM_API_KEY=your-key
ARBITER_LLM_MODEL=zai-org/GLM-5.3-Flash
ARBITER_LLM_REASONING_EFFORT=low
```

If `.env` has no key and no model, the characters give scripted answers. Scripted answers are sufficient for a first test of the game.

## Run the game

```sh
npm run build
npm start
```

Open <http://127.0.0.1:3001>.

If you change the code, use `npm run dev`. Then open <http://127.0.0.1:5173>.

## Let an agent play

```sh
cp ops/players.example.json ops/players.json
npm run build
npm run player -- --model sdu-glm --case banana-mystery --serve --keep
```

- `--model` is a profile name from `ops/players.json`. The `sdu-glm` profile reads `ARBITER_LLM_API_KEY` from `.env`.
- `--case` is one case id. Use `all` for all the cases.
- `--serve` starts a game server for the run.
- `--keep` keeps the game server on until you press Ctrl-C. The replay links work only while the game server is on.

The command prints the score of each game and a `Replay:` link. The command writes the records of the run to `data/player-runs/`.

## Watch a replay

Open the `Replay:` link in a browser. The replay shows the game on the usual game screen. You see the questions, the answers and the notes of the agent.

To save the replay as a video, install `ffmpeg`. Then run this command:

```sh
npm run replay:video -- --url '<replay link>' --out game.mp4
```

## More information

- [docs/reference.md](docs/reference.md) gives all the details: cases, tools, teams, the command centre, settings and tests.
- [DEPLOY.md](DEPLOY.md) tells you how to host the game.
