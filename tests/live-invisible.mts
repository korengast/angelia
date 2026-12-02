/**
 * Live check that a chat message with invisible characters is keyed the same by the daemon (tui.ts,
 * promptKey of what it typed) and by the Stop hook (scripts/turn-origin.mjs, promptKey of the prompt
 * row): keymiss-2011. Claude Code (2.1.332 to 2.1.334) takes out of a typed prompt the characters it
 * calls invisible: on the first Enter it removes them and leaves the rest in the box ("Removed 1
 * invisible character · review and press Enter to send"), and submitPasted's second Enter sends it.
 * On 0.4.18 every message here but the first missed its key, and its answer was dropped.
 *
 * A real `claude` in a throwaway pane named as the canary's (its own tmux server and temp folder),
 * the cheapest model. Not part of `npm test`: it needs a logged-in Claude Code and costs a few calls.
 *
 *   npx tsx tests/live-invisible.mts
 *
 * Prints per message: how the turn ended, whether the answer came, whether the keys match, the key
 * miss or kept line if any. Never prints the conversation or the transcript.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RECORD } from '../src/capabilities/compile.js';
import { Config } from '../src/instance/config/schema.js';
import { canaryModel } from '../src/brain/canary.js';
import { DEFAULT_BIN, locateBin } from '../src/brain/locate.js';
import { tmux, tmuxSocketPath } from '../src/brain/tmux.js';
import { promptKey, TuiBrain } from '../src/brain/tui.js';
import { cleanText } from '../src/core/types.js';

const root = mkdtempSync(join(tmpdir(), `angelia-canary-${process.pid}-`));
const cwd = join(root, 'canary'), stateDir = join(root, 'state');
const socket = `angelia-canary-${process.pid}`;
for (const d of [cwd, stateDir, join(cwd, '.claude')]) mkdirSync(d, { mode: 0o700 });
writeFileSync(join(cwd, RECORD), JSON.stringify({ version: 1, backend: 'claude-code', links: {}, mcpServers: [], mcpStrict: true, deny: [], additionalDirectories: [], blockLines: [], compiledAt: new Date().toISOString() }));
writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
const profile = Config.parse({ profiles: { canary: { cwd, tui: true, permission_mode: 'default', model: await canaryModel() } }, routes: [] }).profiles.canary;
const bin = locateBin(DEFAULT_BIN['claude-code']) ?? 'claude';
const b = new TuiBrain(profile, { id: randomUUID(), started: false }, { bin, tmuxSocket: socket, stateDir });
const bb = b as any;
const logs: string[] = [];
b.on('log', (l: string) => logs.push(l));
const seen: Record<string, unknown>[] = [];
const read = bb.readMarker.bind(bb);
bb.readMarker = () => { const m = read(); if (m && !seen.some((x) => x.at === m.at)) seen.push({ at: m.at, prompt_key: m.prompt_key, prompt_len: m.prompt_len }); return m; };

const env = '[whatsapp group 120363000000000000@g.us \u00B7 Member (972500000000@s.whatsapp.net)]';
const ask = 'Reply with exactly: ok';
const phone = '+972 50\u2011000\u20110000';
const msgs: [string, string][] = [
  ['a U+2011 alone', `${env}\n\nthe number is ${phone}\n\n${ask}`],
  ['b U+200E (LRM) in the number', `${env}\n\nthe number is \u200E${phone}\n\n${ask}`],
  ['c U+202A..U+202C (LRE, PDF) around it', `${env}\n\nthe number is \u202A${phone}\u202C\n\n${ask}`],
  ['d U+2066..U+2069 (LRI, PDI) around it', `${env}\n\nthe number is \u2066${phone}\u2069\n\n${ask}`],
  ['e U+FEFF and U+2060 in it', `${env}\n\nthe number is \uFEFF${phone}\u2060\n\n${ask}`],
  ['f a WhatsApp reply quoting it', `${env}\nReplying to (quoted by the sender's app; author not verified):\n> \u200F\u05D4\u05DE\u05E1\u05E4\u05E8 \u05E9\u05DC\u05D9: \u202A${phone}\u202C\u200F\n\n\u200F\u05EA\u05D5\u05D3\u05D4! ${ask}`],
];

let failed = 0;
try {
  b.start();
  for (const [name, text] of msgs) {
    const from = logs.length, marks = seen.length;
    let result: any;
    for await (const e of b.turn(text)) if (e.kind === 'result') result = e;
    const ended = logs.slice(from).find((l) => l.startsWith('tmux: turn ended by')) ?? '(no end line)';
    const m = seen.slice(marks).at(-1);
    const typed = promptKey(cleanText(text));
    const match = m?.prompt_key === typed;
    const ok = result?.isError === false && /ok/i.test(String(result?.text)) && match;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} | ${name} (${text.length} chars) | ${ended.replace(/ pane=.*/, '')} | answer ${result?.isError ? 'error' : JSON.stringify(String(result?.text ?? '').slice(0, 20))} | key ${match ? 'matches' : `MISSES (hook ${String(m?.prompt_key).slice(0, 8)}/${String(m?.prompt_len)}, typed ${typed.slice(0, 8)})`}`);
    for (const l of logs.slice(from)) if (!l.startsWith('tmux: turn ended by')) console.log('     log |', l.replace(/ pane=.*/, ''));
  }
} finally {
  await b.stop().catch(() => {});
  // Only this run's own: its tmux server, its temp folder, its session's transcript folder.
  await tmux(['kill-server'], { socket });
  rmSync(join(dirname(tmuxSocketPath()), socket), { force: true });
  rmSync(root, { recursive: true, force: true });
  rmSync(join(homedir(), '.claude', 'projects', join(root, 'canary').replace(/[^A-Za-z0-9]/g, '-')), { recursive: true, force: true });
  const priv = join('/private', root);
  rmSync(join(homedir(), '.claude', 'projects', join(priv, 'canary').replace(/[^A-Za-z0-9]/g, '-')), { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
