#!/usr/bin/env node
// Fake headless grok (`grok -p`, Grok Build 1.0.40's flags) for `angelia ask`: one turn, then exit.
// It does on disk what grok does: reads the forked session from GROK_HOME and writes its fork beside
// it. Run under the real sandbox-exec by the tests, so what it is refused is the sandbox's doing.
//   prompt "ASKFAIL"          -> grok's error object, exit 1
//   prompt "WRITE <path>"     -> tries to write the file itself
//   prompt "TOUCH <path>"     -> runs `touch <path>` as a child, the way grok's shell tool would
//   prompt "READ <path>"      -> tries to read the file
//   prompt "LOCK"             -> leaves a folder in its work folder that cannot be removed (mode 0500)
// The answer (`text`) is JSON: argv, prompt, what the forked session held, and each try's outcome.
import { chmodSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const opt = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const prompt = readFileSync(opt('--prompt-file'), 'utf8');
if (prompt.includes('ASKFAIL')) { process.stdout.write(JSON.stringify({ type: 'error', message: 'model unavailable' }) + '\n'); process.exit(1); }
const sessions = join(process.env.GROK_HOME || join(homedir(), '.grok'), 'sessions', encodeURIComponent(process.cwd()));
const resumed = opt('--resume'), id = opt('--session-id');
let recalled = null;
if (resumed) recalled = readFileSync(join(sessions, resumed, 'chat_history.jsonl'), 'utf8').trim();
mkdirSync(join(sessions, id), { recursive: true });
writeFileSync(join(sessions, id, 'chat_history.jsonl'), `${recalled ?? ''}\n${JSON.stringify({ prompt })}\n`);
if (prompt.includes('LOCK')) { const d = join(process.env.TMPDIR, 'locked'); mkdirSync(join(d, 'in'), { recursive: true }); chmodSync(d, 0o500); }
const tries = {};
const tryIt = (k, f) => { try { tries[k] = f(); } catch (e) { tries[k] = e.code ?? String(e.message); } };
for (const m of prompt.matchAll(/^(WRITE|TOUCH|READ) (\S+)$/gm)) {
  const [, verb, path] = m;
  if (verb === 'WRITE') tryIt(`WRITE ${path}`, () => { appendFileSync(path, 'x'); return 'wrote'; });
  if (verb === 'READ') tryIt(`READ ${path}`, () => readFileSync(path, 'utf8'));
  if (verb === 'TOUCH') { const r = spawnSync('/usr/bin/touch', [path], { encoding: 'utf8' }); tries[`TOUCH ${path}`] = r.status === 0 ? 'touched' : r.stderr.trim(); }
}
// Pretty-printed over many lines, as grok 1.0.40 prints it.
process.stdout.write(JSON.stringify({ text: JSON.stringify({ argv, prompt, recalled, tries, cwd: process.cwd() }), stopReason: 'end_turn', sessionId: id, requestId: 'r1', thought: 'x', usage: { output_tokens: 1 } }, null, 2) + '\n');
