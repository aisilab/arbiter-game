# Deploy Arbiter

There are three ways to deploy Arbiter. They need nothing besides Node.js or Docker.

- **[One Mac for a 200-player event](#hosting-200-players-on-a-mac).** The game server, admin page and metrics run on one Mac, reached over a Cloudflare Tunnel or a closed LAN. Use this for a study.
- **One Docker web service for a small colleague demo.** The [Dockerfile](Dockerfile) builds the browser game and serves it with the Node.js interview API from the same origin. Sections 1–5 use Render; a [local Docker smoke test](#local-docker-smoke-test) checks the container before deployment or on another Docker host.
- **[Docker on your own machine, with text edits saved to the checkout](#docker-with-text-edits-saved-to-the-checkout).** `docker compose` runs the game and the admin page from a git clone. Use this when other people edit prompts and text on the admin page and you commit their edits.

## Current deployment limits

- **Every browser has its own game.** Players do not share or reset each other's case.
- **Run one instance.** Games live in process memory and are replayed from the logs; multiple replicas would not share them.
- **Restarts resume games from the logs on the persistent disk.** Sign-ins also survive when `ARBITER_SECRET` is set; without it they reset.
- **The access code is shared.** It protects the API and session exports; static game assets remain publicly accessible. It does not provide separate participant accounts or an administrator-only export role.


## 1. Prepare the repository

Commit and push the whole repository to the branch you intend to deploy. Include `package-lock.json`, the server and client sources, and all PNG assets under `public/assets/` (one folder for each world: `banana`, `department`, `factory`, `friends`, `renaissance`, `tabletop` and `tower`).

Keep `.env`, `node_modules/`, `dist/`, `data/`, and test outputs out of the commit. The demo's [.gitignore](.gitignore) and [.dockerignore](.dockerignore) cover these generated files and the local environment file.

Optional local validation, from the repository root, with a current Node.js 22 installation or newer:

```sh
npm ci
npm test
npm run build
```

For browser verification, use the commands in [docs/reference.md](docs/reference.md#validate). These checks use a separate rehearsal server and do not require the live model key.

## 2. Create the Render web service

In Render, create a **Web Service**, connect the Arbiter repository, and select the branch containing the committed demo. Configure:

| Setting | Value |
| --- | --- |
| Branch | `main`, or the branch you pushed |
| Root Directory | Leave empty (the repository root) |
| Language / Runtime | Docker |
| Dockerfile Path | `./Dockerfile` |
| Docker Build Context | `.` |
| Docker Command | Leave unset; use the Dockerfile's `CMD` |
| Health Check Path | `/api/access` |
| Instances | 1 |

Docker paths are relative to the selected root directory. Render builds the image using the Dockerfile, so a separate dashboard build command is unnecessary. See [Render's Docker guide](https://render.com/docs/docker) and [root-directory settings](https://render.com/docs/monorepo-support#root-relative-settings).

Choose a paid web service if you need persistent investigation logs: Render's persistent disks require a paid service. See [persistent disk setup](https://render.com/docs/disks).

The Docker image does not carry the whole 200-player backend yet:

- `ops/` is not copied into the image. For [several endpoints with failover](docs/reference.md#llm-fallback), mount your endpoints file into the container and point `ARBITER_ENDPOINTS` at it. Single-endpoint mode works as is.
- `scripts/` is not copied into the image. Run the preflight check from a checkout.
- The admin listener binds 127.0.0.1 inside the container, so it cannot be reached from outside. `GET /api/health` returns `{"ok":true}` and also works as the health check path.

## 3. Configure environment variables

Set these in the service's environment settings. Replace the angle-bracket placeholders with actual values; keep credentials in the hosting platform rather than committing them to Git.

```dotenv
HOST=0.0.0.0
PORT=3001
ARBITER_DATA_DIR=/app/data
ARBITER_ACCESS_CODE=<strong shared demo password>

ARBITER_LLM_BASE_URL=https://ai.cloud.sdu.dk/v1
ARBITER_LLM_MODEL=zai-org/GLM-5.3-Flash
ARBITER_LLM_REASONING_EFFORT=low
ARBITER_LLM_API_KEY=<your model API key>

ARBITER_LLM_MAX_COMPLETION_TOKENS=2048
ARBITER_LLM_TIMEOUT_MS=60000
```

The SDU endpoint and model above match the demo's existing configuration. The deployed server must have network access to that endpoint, and its API key must have permission to use the model. Another HTTPS endpoint can be used if it implements OpenAI-compatible `POST /chat/completions`. The base URL includes `/v1`, but not `/chat/completions`.

For **scripted rehearsal**, leave both `ARBITER_LLM_API_KEY` and `ARBITER_LLM_MODEL` empty or unset. Setting only one prevents startup. Keep the access code configured if the shared case and exports should require a password. An empty access code leaves the API open.

The token budget includes model reasoning tokens. A truncated answer is retried once at up to twice the initial budget, capped at 8,192 tokens; both attempts share the configured timeout. Live errors are shown to the player rather than replaced with scripted answers.

The production image receives settings through environment variables. It does not contain the local `.env` file or load one at startup. Redeploy or restart after changing settings.

## 4. Attach persistent storage

Add a persistent disk with mount path **`/app/data`**, matching `ARBITER_DATA_DIR`. Choose a size suitable for the expected number of text logs.

Only files under that mount path persist across deploys and restarts. Without a disk, logs written to the container filesystem are temporary. A Render disk is attached to one instance and prevents zero-downtime deployments, so deploy between investigators. See [disk limitations](https://render.com/docs/disks#disk-limitations-and-considerations).

The container runs as the `node` user. The mounted directory must be writable by that user. If the first case fails with a storage-permission error, check mount ownership and permissions instead of making the directory world-writable.

## 5. Deploy and verify

Deploy the service and open its HTTPS URL. Render's [web-service guide](https://render.com/docs/web-services) explains service creation and port binding.

Check the unauthenticated health endpoint, replacing the hostname:

```sh
curl --fail --silent --show-error https://YOUR-SERVICE.onrender.com/api/access
```

With an access code configured and no login cookie, the expected response is:

```json
{"authorized":false,"protected":true}
```

This endpoint checks that the API responds. It does not test model credentials or the ability to write a session log. Complete one smoke-test investigation before sharing the URL:

1. Sign in with the shared access code and start a case.
2. Confirm the grove, detective walk cycle, and monkey idle animations load.
3. Ask each monkey a question.
4. Confirm the interview badge matches the intended mode: live or scripted rehearsal.
5. Submit a guess, read the debrief, and export the session's JSONL file.
6. Start a new case for the next investigator. Confirm the earlier JSONL file remains in `/app/data`.

Share the HTTPS URL and access code with colleagues. Keep the model API key in the service configuration.

## Updates, logs, and rollback

Deploy updates between players. Push the new source and assets to the configured branch, then trigger a deployment, or let the service's auto-deploy setting do so. Use manual deployments if you need to control when an active investigation is interrupted.

Record the Git commit associated with a working release. To roll back, redeploy that known-good commit using the hosting platform. Recheck the environment settings and disk attachment, then repeat the smoke test. Rolling back the application does not restore an unfinished session or revert its log files.

Logs are stored as `/app/data/live/sessions/<session-id>.jsonl`, where `live` is the value of `ARBITER_ENV` (see [Running several events](#running-several-events), and [research records](docs/reference.md#research-records) for the record fields). **Export session** downloads the current session only; older sessions remain on disk after reset. Copy older logs through the host's supported file-access or backup tools. Keep backups before deleting a service or disk. Logs contain submitted questions, answers, and verdicts.

Restarting the service preserves files on the mounted disk. Games resume from their logs; players must sign in again unless `ARBITER_SECRET` is set.

## Running several events

Give each event its own data folder. Set `ARBITER_ENV` to the event name before the server starts:

```dotenv
ARBITER_ENV=imada-cup-2026
```

All records for that event are then written under `<ARBITER_DATA_DIR>/<ARBITER_ENV>/`. Without the variable the folder is `live`.

```text
/app/data/imada-cup-2026/
  sessions/<session-id>.jsonl   one file per game: every player action
  traces/<session-id>.jsonl     one file per game: every model call with the full prompt, reply and reasoning
  traces/probes.jsonl           model calls outside a game (editor test chats, probes)
  teams.jsonl                   team check-ins
  system.jsonl                  admin actions and endpoint changes
  content/                      history of text edits
```

Before each event:

1. Choose a new name. Use only letters, digits and dashes: the value becomes a folder name and is not checked.
2. Put it where the server reads its environment: the `.env` file for Docker Compose and for the Mac setup, or the environment settings of the hosting platform. Compose already passes `.env` to the container, so the compose file needs no change.
3. Restart the server (`docker compose up -d` recreates the container when `.env` changed).
4. Open the admin page. The line under **Server health** shows the folder in use, for example `/app/data/imada-cup-2026`. Check that it ends in the new name and does not say NOT WRITABLE.

What a new name changes:

- The team list and the leaderboard start empty. Team names from other events are free again.
- The round state on the admin page starts fresh.
- Each game records the name in the `env` field of its `session_started` event, so files from different events stay identifiable after you merge them.

What a new name does not change:

- Text edits published on the admin page. They are in the content folder (`ARBITER_CONTENT_DIR`), not in the event folder, so they carry over to the next event.
- Games from earlier events. Their folders stay on the disk untouched. To return to one, set its name again.

For several rounds inside one event, keep the same name and use the round control on the admin page.

After each event, copy the event folder off the server. It is the complete record of the event.

```sh
docker compose cp arbiter:/app/data/imada-cup-2026 ./backup/imada-cup-2026
```

Without Docker, copy `data/imada-cup-2026/` from the app directory. The files contain questions, answers, model reasoning and verdicts; treat them as research data.

Two events at the same time need two servers, each with its own `ARBITER_ENV`, its own ports and its own content folder.

## Local Docker smoke test

Run these commands from the repository root. Docker must be installed and running. Keep an existing `.env`; copy the example only if the file does not exist, then edit its values for the intended mode.

```sh
test -f .env || cp .env.example .env
docker build -t arbiter-game .
docker run --detach --name arbiter-demo --restart unless-stopped \
  --publish 127.0.0.1:3010:3001 \
  --env-file .env \
  --env HOST=0.0.0.0 \
  --env PORT=3001 \
  --env ARBITER_DATA_DIR=/app/data \
  --mount type=volume,source=arbiter-data,target=/app/data \
  --mount type=bind,source="$(pwd)/content",target=/app/content \
  arbiter-game
```

Open [http://127.0.0.1:3010](http://127.0.0.1:3010). Port 3010 avoids the usual local development ports, 3001 (game) and 3002 (admin page). The explicit overrides also prevent the local `.env` values for `HOST` and the data directory from breaking container access or persistence.

```sh
docker logs --tail 50 arbiter-demo
curl --fail --silent --show-error http://127.0.0.1:3010/api/access
```

Stop the smoke-test container when finished:

```sh
docker stop arbiter-demo
docker rm arbiter-demo
```

These commands preserve the named `arbiter-data` volume. Reuse it for subsequent runs to keep the logs. If a container with this name already exists, stop and remove that specific container before repeating `docker run`.

For a VPS deployment, place an HTTPS reverse proxy in front of the loopback-bound port. Forward the original HTTPS scheme so the application marks its login cookie secure. Allow enough response time for the configured model deadline; a 90-second proxy response timeout accommodates the default 60-second model timeout.

## Docker with text edits saved to the checkout

Use this when people edit prompts and text on the admin page and the edits must end up in the git repository. [docker-compose.yml](docker-compose.yml) runs one container from a clone and mounts `content/` from that clone, so every Publish writes a file you can commit.

### Before the first deploy

The compose file and the admin text editor must be on GitHub, or a fresh clone will not have them. Check on the machine you develop on:

```sh
git status -sb                                   # main must not be "ahead" of origin
git ls-files docker-compose.yml   # must print the path
git grep -n ARBITER_ADMIN_HOST -- server/index.mjs   # must print a match
```

If any check fails, commit and push first.

### On the deploy machine

```sh
git clone <repository url> arbiter-game
cd arbiter-game
git checkout <branch>        # the branch the text edits belong on
cp .env.example .env
```

Edit `.env`. It is not in git, and `docker compose` refuses to start without it.

- `ARBITER_ADMIN_PASSWORD` is required. Without it there is no admin page and nobody can edit text.
- `ARBITER_SECRET` keeps sign-ins across restarts (`openssl rand -hex 32`).
- `ARBITER_ACCESS_CODE` and the model endpoint settings are needed for a real event. With only the password set, the game answers from the rehearsal scripts.
- Leave `HOST`, `PORT`, `ARBITER_ADMIN_HOST`, `ARBITER_ADMIN_PORT`, `ARBITER_DATA_DIR` and `ARBITER_CONTENT_DIR` alone: the compose file sets them.

Start it:

```sh
docker compose up --build -d
docker compose logs --tail 20
curl --fail --silent --show-error http://127.0.0.1:3001/api/health
```

The log must name both listeners and warn that the admin listener binds `0.0.0.0`. That warning is expected here: the compose file publishes the port on the host's loopback only.

- Game: `http://127.0.0.1:3001`. Put an HTTPS reverse proxy or a tunnel in front of it for players.
- Admin: `http://127.0.0.1:3002/admin`. From another machine, forward it first with `ssh -L 3002:127.0.0.1:3002 user@host`. Never put the admin port on the public tunnel, and never remove the `127.0.0.1:` prefix from the port mappings.

### Check that edits reach the checkout

Do this once after each deploy. Open the admin page, open the editor, change one text and press Publish. Then on the deploy machine:

```sh
git status --short content
```

It must list `content/game.json` or a file under `content/cases/`. Restore the authored text from History if the edit was only a test; the file then disappears. If nothing is listed, the `content` mount is missing: start the container with `docker compose`, from ``. On a Linux host the container writes as uid 1000, so `content/` must be writable by that user.

### Save the edits to git

The server never runs git. When the editors are done, on the deploy machine:

```sh
git diff content
git add content
git commit -m "Content edits"
git push
```

Edits apply to new games only; a running game keeps the text it started with. A `git pull` that changes `content/` needs `docker compose restart` before the server reads it.

### Update and stop

```sh
git pull && docker compose up --build -d   # update; commit or stash content edits first
docker compose down                        # stop; the logs in the arbiter-data volume and the content files stay
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Docker build cannot find `package.json`, `client`, or `public` | Leave the root directory empty, set the Dockerfile path to `./Dockerfile`, and build context to `.`. Include all demo sources and assets in the pushed commit. |
| Service starts but the URL is unavailable | Bind to `HOST=0.0.0.0` inside the container and use the configured `PORT`. Check the deployment logs and `/api/access`. |
| First case fails to save, or logs disappear after deployment | Match the disk mount and `ARBITER_DATA_DIR` to `/app/data`; verify that the `node` user can write there. |
| Startup reports missing model configuration | Set both the model and API key for live mode, or leave both empty for rehearsal. |
| UI shows scripted rehearsal unexpectedly | Check that both live-mode variables were saved and the service restarted. |
| Interviews fail with credential, rate-limit, or timeout errors | Check the provider-specific message, key permissions, endpoint reachability, and configured model. The health endpoint alone does not validate these. |
| Changes or new sprites do not appear | Confirm the intended commit was deployed, PNGs under `public/` were committed, and reload the page to load the new browser bundle. |

## Production with compose.shipyard.yml

The event server runs [compose.shipyard.yml](compose.shipyard.yml). The shipyard `services-stack.yml` includes it, so its path there must be `.../compose.shipyard.yml` (the file sits at the repository root). The service is `imadacup`, with the data volume `imadacup-data`, and Traefik serves the game and the admin page on two hostnames. Its `env_file` is the `.env` at the repository root. Three models (GLM-5.3-Flash, DeepSeek, then the self-hosted one) come from [ops/endpoints.shipyard.json](ops/endpoints.shipyard.json).

To update the server, run `git pull` in this checkout, then rebuild and restart the `imadacup` service from the shipyard stack folder:

```sh
docker compose -f services-stack.yml up -d --build imadacup   # or the stack's usual rebuild command
```

Do not run `docker compose -f compose.shipyard.yml` on its own. That makes a separate Compose project named after the checkout folder, which starts a second `imadacup` container (a port and Traefik clash) with a new, empty `<folder>_imadacup-data` volume.

Because the stack includes the file, the volume name comes from the stack's project, so moving the file to the repository root does not change the data volume; only the include path changes. The `.env` that `env_file` reads is the same root `.env` as before (the old path `../../.env` from `demos/override/` pointed to it).

Admin text edits are written to `content/` in this checkout. Commit and push them before you pull.

## Old setting names and the old Docker volume

Settings were called `OVERRIDE_*` before the product was named Arbiter. The server still accepts the old names, so an existing `.env` keeps working. It copies each `OVERRIDE_X` to `ARBITER_X` when `ARBITER_X` is not set, and it prints one warning at start that lists the old names in use. If both names are set with different values, the `ARBITER_*` value wins and the warning names the setting. An empty `ARBITER_X=` also stops the old name. Rename the settings when you can.

The cookies and browser storage keys changed too, and they have no fallback. After the first start on this version each player enters the access code again and each admin enters the password again.

`docker-compose.yml` now uses the project name `arbiter`, so its data volume is `arbiter_arbiter-data`. To carry the logs from an older volume named `override_override-data`, run this once while the game is stopped:

```sh
docker run --rm -v override_override-data:/from -v arbiter_arbiter-data:/to alpine cp -a /from/. /to/
```

## Hosting 200 players on a Mac

The game server runs straight from a checkout with `npm start`, without Docker. Not included yet: launchd units, off-machine backup, and Grafana. Prometheus config and alert examples are in [ops/prometheus.yml](ops/prometheus.yml). Back up `data/` by hand until a backup job exists, and restart the server by hand after a crash; games resume from their logs.

### 1. Install and check

On the host Mac, with Node.js 22.6 or newer, from the repository root on `main`:

```sh
git pull origin main
npm ci
npm test
npm run build
```

`npm start` serves the built `dist/` folder, so rebuild after every pull.

### 2. Configure `.env`

`npm start` reads `.env`. Start from the example with `cp .env.example .env`, then set:

```dotenv
NODE_ENV=production
ARBITER_ACCESS_CODE=<shared player password>
ARBITER_SECRET=<output of: openssl rand -hex 32>
ARBITER_ADMIN_PASSWORD=<output of: openssl rand -hex 32>
ARBITER_APP_COMMIT=<output of: git rev-parse --short HEAD>
HOST=127.0.0.1
ARBITER_TRUST_PROXY=1
```

- `NODE_ENV=production` keeps draft cases hidden, whatever `ARBITER_DEV_TOOLS` says.
- `ARBITER_SECRET` keeps sign-ins valid across restarts. Without it, every restart signs all players out.
- `ARBITER_ADMIN_PASSWORD` starts the admin listener on `127.0.0.1:3002`. Without it, there is no admin page and no `/metrics`. The old name `ARBITER_ADMIN_TOKEN` still works but prints a warning.
- `HOST=127.0.0.1` with `ARBITER_TRUST_PROXY=1` is for a Cloudflare Tunnel: the login limiter then sees each player's own address. On a closed LAN, set `HOST=0.0.0.0` and leave `ARBITER_TRUST_PROXY` empty.
- `ARBITER_ADMIN_TRUST_PROXY=1` (default off) makes the admin port trust `CF-Connecting-IP`, `X-Forwarded-For` and `X-Forwarded-Proto`. Set it only when the admin port sits behind a proxy that overwrites those headers (for example a Cloudflare Access hostname), never for the SSH forward or Tailscale: otherwise anyone who reaches the port can rotate the header and dodge the sign-in limits. `ARBITER_TRUST_PROXY` does not affect the admin port.
- `ARBITER_PUBLIC_URL` (optional) is the public address of the game, for example `https://arbiter.example.org`. The command centre uses it for its big-screen link (`/?view=board`).
- `ARBITER_APP_COMMIT` is recorded in every `session_started`. Update it after each pull.

For the model, choose one:

- **One endpoint:** set `ARBITER_LLM_BASE_URL`, `ARBITER_LLM_API_KEY` and `ARBITER_LLM_MODEL`, as in [section 3](#3-configure-environment-variables).
- **Failover across several endpoints:** copy `ops/endpoints.example.json` to `ops/endpoints.json` and replace the example URLs and models. Then set `ARBITER_ENDPOINTS=ops/endpoints.json` and one `ARBITER_ENDPOINT_<X>_KEY` for each `keyEnv` in the file. The file holds no keys. When `ARBITER_ENDPOINTS` is set, the single-endpoint variables are ignored. See [LLM fallback](docs/reference.md#llm-fallback).

### 3. Prepare the machine

- Raise the connection queue limit: `sudo sysctl -w kern.ipc.somaxconn=1024`. macOS defaults to 128 and the server asks for 1024; below that, a burst of arrivals gets connection resets. The setting resets on reboot, so check it with `sysctl -n kern.ipc.somaxconn` before each event.
- Run `caffeinate -dims` for the whole event. Turn Power Nap off, keep the power adapter connected and the lid open.
- Turn off automatic macOS updates and scheduled restarts. Freeze the configuration 48 hours before, and do no development on the machine during the event.
- Use Ethernet, not Wi-Fi.

### 4. Rehearse

- `npm run loadtest` plays 200 simulated players against a mock model, including endpoint failures and a server restart. All scenarios must pass.
- `node --env-file-if-exists=.env scripts/preflight.mjs --capacity --out preflight.json` sends real questions to each configured endpoint, measures capacity in steps, and checks the connection queue limit. It exits with code 2 when the limit is below 1024. Review the report.
- Do a full test session with `ARBITER_ENV=rehearsal`, so it is logged under `data/rehearsal/` instead of `data/live/`. `ARBITER_ENV` only chooses the data folder: interviews stay live while the model keys are set. For scripted answers, leave the model variables empty.
- Test the backup target (a manual copy of `data/`).

### 5. Start and expose

```sh
npm start
```

The startup line names the interview mode and both listeners, for example `The Banana Mystery: http://127.0.0.1:3001 · live interviews · admin http://127.0.0.1:3002`. A warning about `ARBITER_SECRET` means sign-ins will not survive a restart.

- **Over the internet:** run a named Cloudflare Tunnel (`cloudflared`) to `http://localhost:3001` only. Cloudflare's 100 s proxy timeout exceeds the 60 s LLM deadline.
- **On a closed LAN:** give players a fixed address or `.local` name, and check that the Wi-Fi does not isolate clients.

From a machine outside, `curl --fail https://<your-host>/api/health` must return `{"ok":true}`.

### 6. Run the event

The admin page is `http://127.0.0.1:3002/admin`; sign in with the admin password. From another machine, open an SSH tunnel first with `ssh -L 3002:127.0.0.1:3002 user@mac`. Never expose the admin port through the Cloudflare Tunnel. The page is the command centre, with a failover banner and a big-screen link: players, tiles, message log, funnel and rounds (see [the reference](docs/reference.md#the-command-centre)). Prometheus scrapes `/metrics` on the same port with the password ([ops/prometheus.yml](ops/prometheus.yml)).

Everyone who edits text uses the same admin page and the same password. Open `http://127.0.0.1:3002/admin`, sign in once, then open the editor from the page. The admin port is never on the public (player) tunnel. Reach it either over the same SSH forward as the operator (`ssh -L 3002:127.0.0.1:3002 user@mac`), or over Tailscale, or over a separate hostname that an identity policy protects (for example Cloudflare Access requiring a login) and that points at `http://127.0.0.1:3002`. In the last case set `ARBITER_ADMIN_HOSTS=<that hostname>` so the listener accepts the `Host` header. There are no maker tokens any more. See [README](README.md#editing-text-from-the-admin-page).

Edits are saved as JSON files in `content/`. With Docker, run `docker compose up --build -d` from the repository root: [docker-compose.yml](docker-compose.yml) mounts `content/` from the checkout, so every published edit shows up in `git status` on the host, and it opens the admin page on `http://127.0.0.1:3002/admin`. A plain `docker run` needs the `content` bind mount for the edits and `ARBITER_ADMIN_HOST=0.0.0.0` plus a loopback port mapping for the admin page. After the event, commit them from the event machine: `git diff content`, then `git add`, `git commit` and `git push`. The server never runs git.

One hour before:
- Start the server and confirm `/admin/health` is green.
- Open the command centre over the SSH forward and check the tiles are green.
- Press *Start round* for each session, with a clear label.

During:
- Watch the command centre, above all the LLM error-rate tile, and `/metrics`. When pinning or moving endpoints, type the reason.
- If a player sees an error, they reload the page; the game resumes from its log.
- Never delete `data/`.

After:
1. `POST /admin/sessions/pause` and let pending answers finish.
2. Copy `data/` off the machine.
3. Review incidents in `system.jsonl`.
4. Rotate the keys.

For case details and research-event fields, see [docs/reference.md](docs/reference.md).
