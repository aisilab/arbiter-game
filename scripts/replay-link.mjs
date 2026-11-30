// Print the replay link of a recorded game: npm run replay:link -- --session <id> --url <site>
import { fileURLToPath } from 'node:url';
import { replayKey } from '../server/replay.mjs';

export function replayLink({ session, url, secret }) {
  return `${url.replace(/\/+$/, '')}/?replay=${session}&key=${replayKey(secret, session)}`;
}

function parse(argv) {
  const out = { session: null, url: 'http://127.0.0.1:3001' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag !== '--session' && flag !== '--url') throw new Error(`Unknown flag ${flag}.`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value.`);
    out[flag.slice(2)] = value;
  }
  if (!out.session) throw new Error('--session is required.');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(out.session)) throw new Error('--session must be a session id (a UUID).');
  return out;
}

function main(argv, env) {
  try {
    const { session, url } = parse(argv);
    const secret = env.ARBITER_SECRET;
    if (!secret) throw new Error('ARBITER_SECRET is not set. Use the secret of the server that holds the game.');
    console.log(replayLink({ session, url, secret }));
  } catch (error) {
    console.error(`replay-link: ${error.message}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2), process.env);
