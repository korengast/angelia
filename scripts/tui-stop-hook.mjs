#!/usr/bin/env node
/**
 * Claude Code Stop hook for Angelia's sessions. No model, no network, always exit 0: a hook that
 * throws would freeze the agent.
 *
 * At the end of every turn Claude hands this script a JSON payload on stdin. In a tui-mode session it
 * writes the turn's final answer to the file named by ANGELIA_TUI_MARKER, and the daemon — which is
 * polling that file — delivers it to the chat. Unlike the gateway this replaces, the hook itself sends
 * nothing: delivery, chunking and the session map stay in one place.
 *
 * When `--checks <file>` is passed, each plugin-registered Stop check module is invoked once per turn
 * (`stop_hook_active` guards against blocking a retry a second time). `--print` runs checks without a
 * TUI marker.
 *
 * The marker also says what started the turn (turn-origin.mjs): `origin`, `origin_why`, `prompt_at`,
 * `prompt_key`, `prompts`, `origin_ids`. The daemon reads those for a turn it did not type itself: the
 * end of a background task that a turn of the chat started wakes the agent, and its answer reaches the
 * chat; a turn a person typed in the Claude app never does.
 *
 * With no marker in the environment and no `--print`, the session belongs to whoever started it by
 * hand, so the hook does nothing at all.
 */
import { readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import * as nodeModule from 'node:module';
import { isAbsolute, relative } from 'node:path';
import { rowShapes, turnJoins, turnOrigin } from './turn-origin.mjs';

const print = process.argv.includes('--print');
const checksAt = process.argv.indexOf('--checks');
const checksFile = checksAt >= 0 ? process.argv[checksAt + 1] : undefined;
const marker = process.env.ANGELIA_TUI_MARKER;
if (!marker && !print) process.exit(0);

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };

let payload = {};
try { payload = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { payload = {}; }
if ((payload.hook_event_name ?? 'Stop') !== 'Stop') process.exit(0);

/** The turn's answer: assistant text written after the last tool call or user message. Text that a
 *  tool call follows is a progress line, not the answer, and the daemon already showed it. */
function finalText(raw) {
  let trailing = [];
  for (const line of raw.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const content = row?.message?.content;
    if (row.type === 'user') trailing = [];
    else if (row.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'text' && String(b.text ?? '').trim()) trailing.push(String(b.text).trim());
        else if (b?.type === 'tool_use') trailing = [];
      }
    }
  }
  return trailing.join('\n\n').trim();
}

const transcript = String(payload.transcript_path ?? '');
let rawTranscript;
const loadTranscript = () => {
  if (rawTranscript === undefined) rawTranscript = transcript ? read(transcript) : '';
  return rawTranscript;
};

let text = String(payload.last_assistant_message ?? '').trim();
// Stop can fire a beat before the last row is flushed to the transcript.
for (let i = 0; i < 40 && !text && transcript; i++) {
  rawTranscript = read(transcript);
  text = finalText(rawTranscript);
  if (!text) sleep(250);
}

// Plugin-registered Stop checks run at most once per turn (`!stop_hook_active`), failing open on error.
if (checksFile && !payload.stop_hook_active && text) {
  let checks = [];
  try { checks = JSON.parse(readFileSync(checksFile, 'utf8')); } catch { checks = []; }
  // A check script may import only node: builtins and files inside its own plugin folder (its pinned
  // node_modules among them): a bare import Node would find higher up (~/node_modules) is outside the pin.
  const folders = [];
  const inside = (file, dir) => { const r = relative(dir, file); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
  const realOf = (url) => { const p = fileURLToPath(url); try { return realpathSync(p); } catch { return p; } };
  const hooked = typeof nodeModule.registerHooks === 'function';
  if (hooked) {
    nodeModule.registerHooks({
      resolve(specifier, context, nextResolve) {
        const out = nextResolve(specifier, context);
        if (!context.parentURL?.startsWith('file:') || !out.url.startsWith('file:')) return out;
        const parent = realOf(context.parentURL);
        const own = folders.find((d) => inside(parent, d));
        if (own && !inside(realOf(out.url), own)) throw new Error(`a stop check may import only files in its plugin folder; refused ${realOf(out.url)}`);
        return out;
      },
    });
  }
  if (Array.isArray(checks)) {
    for (const entry of checks) {
      if (!entry?.script) continue;
      try {
        // The script the daemon registered at start (after the plugin pin check): a swap since then, or
        // an entry with no hash to compare, is refused.
        if (typeof entry.sha256 !== 'string' || !entry.sha256) throw new Error('no sha256 for the script; not run');
        if (typeof entry.dir !== 'string' || !entry.dir || !hooked) throw new Error(hooked ? 'no plugin folder for the script; not run' : 'this Node cannot hold the script to its folder; not run');
        const dir = realOf(pathToFileURL(entry.dir).href);
        if (!inside(realOf(pathToFileURL(String(entry.script)).href), dir)) throw new Error('script is outside its plugin folder; not run');
        if (!folders.includes(dir)) folders.push(dir);
        if (createHash('sha256').update(readFileSync(String(entry.script))).digest('hex') !== entry.sha256) {
          throw new Error('script changed since the daemon started; not run');
        }
        const mod = await import(pathToFileURL(String(entry.script)).href);
        if (typeof mod.check !== 'function') continue;
        const res = await mod.check({
          text,
          transcript,
          rawTranscript: loadTranscript(),
          payload,
          config: entry.config ?? {},
        });
        if (res?.block === true && typeof res.reason === 'string' && res.reason) {
          process.stdout.write(JSON.stringify({ decision: 'block', reason: res.reason }));
          process.exit(0);
        }
      } catch (e) {
        // A failing Stop check must never freeze the agent: it fails open, but says so.
        try { process.stderr.write(`angelia stop check ${String(entry.script)} failed: ${String(e?.message ?? e).slice(0, 200)}\n`); } catch { /* nothing */ }
      }
    }
  }
}

if (marker) {
  try {
    // What started the turn, for the daemon's reader between turns. A transcript that cannot be read
    // or parsed says `unknown`, which is never delivered; the marker is written either way.
    let origin = { origin: 'unknown', origin_why: 'no transcript' };
    // A typed turn also says what joined it that nobody typed (turnJoins): an adopted turn is held for it.
    try { if (transcript) { const raw = loadTranscript(); origin = turnOrigin(raw); if (origin.origin === 'prompt') origin = { ...origin, ...turnJoins(raw) }; } } catch { origin = { origin: 'unknown', origin_why: 'the transcript could not be read' }; }
    // For measuring a new Claude Code: the shape of the last rows, names and flags only (rowShapes).
    if (process.env.ANGELIA_TUI_ORIGIN_DEBUG && transcript) { try { const raw = loadTranscript(); origin = { ...origin, origin_rows: process.env.ANGELIA_TUI_ORIGIN_DEBUG === 'keys' ? rowShapes(raw, 40, { keys: true }) : rowShapes(raw) }; } catch { /* a measurement only */ } }
    // Written whole, then moved into place: the daemon reads this file between turns too, at any moment.
    writeFileSync(`${marker}.tmp`, JSON.stringify({ text, transcript_path: transcript, session_id: payload.session_id ?? '', at: Date.now(), ...origin }));
    renameSync(`${marker}.tmp`, marker);
  } catch { /* the daemon falls back to its own timeout */ }
}
process.exit(0);
