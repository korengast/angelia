// @ts-nocheck: a fuzz kept as the reviewer wrote it (rv9, 2026-12-02), plain JavaScript in a test file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnJoins, turnOrigin, promptKey } from '../scripts/turn-origin.mjs';

// The reviewer's fuzz of the Stop hook (0.4.18 rechecks): random sequences of the owner's and the chat's
// prompts, slash commands (local, with output, that query the model) and queued messages. A "leak" is a
// turn the owner had a hand in that the hook proves the chat's; a "loss" is a chat-only turn it holds.
// Fixed seeds, short runs. Base 0.4.17 (0584207) gave, for these seeds and sizes: 22 leak shapes and 261
// loss shapes (no split), 104 and 360 (split). The counts here may only go down. Step 8 (a command's output
// puts the turn back as it stood; meta output in a running turn settles nothing, as 0.4.17) took the leaks
// to 0 and the losses from 139 to 197 (no split: the owner's meta-output command in the chat's running
// turn is held again, as 0.4.17) and from 315 to 214 (split).
function fuzz(seed0: number, N: number, split: boolean) {
  let seed = seed0;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const iso = (at) => new Date(at).toISOString();
  const cmdText = (n) => `<command-name>/${n}</command-name>\n<command-message>${n}</command-message>\n<command-args></command-args>`;
  const CHAT = new Set();

  const leaks = new Map<string, string>(), losses = new Map<string, number>();
  let ends = 0;
  for (let run = 0; run < N; run++) {
    let t = 1_700_000_000_000, rows = [], desc = [], busy = false, who = new Set(), mid = 0, tool = 0, uniq = 0;
    const tick = () => { t += pick([0, 0, 200, 1000, 2900, 3100, 60000]); return t; };
    const P = (text) => ({ type: 'user', timestamp: iso(tick()), origin: { kind: 'human' }, message: { role: 'user', content: text } });
    const meta = (text) => ({ type: 'user', isMeta: true, timestamp: iso(tick()), message: { role: 'user', content: text } });
    const outRow = (isMeta) => ({ type: 'user', ...(isMeta ? { isMeta: true } : {}), timestamp: iso(tick()), message: { role: 'user', content: '<local-command-stdout>ok</local-command-stdout>' } });
    const text = () => ({ type: 'assistant', timestamp: iso(tick()), message: { id: `m${++mid}`, role: 'assistant', content: [{ type: 'text', text: 'words' }] } });
    const call = (split) => { const id = `t${++tool}`; const m = `m${++mid}`; const pre = rnd() < 0.5 || split ? [{ type: 'assistant', timestamp: iso(tick()), message: { id: m, role: 'assistant', content: [{ type: 'text', text: 'working' }] } }] : []; if (split) { rows.push(...pre); pre.length = 0; split(); } return [...pre, { type: 'assistant', timestamp: iso(tick()), message: { id: m, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] } }, { type: 'user', timestamp: iso(tick()), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }]; };
    const qp = (textv) => ({ type: 'attachment', timestamp: iso(tick()), attachment: { type: 'queued_command', prompt: textv, origin: { kind: 'human' } } });
    const local = (by) => { const v = pick(['plain', 'meta', 'none', 'plain-nocaveat']); const name = `${by}loc${++uniq}`; const c = cmdText(name); if (by === 'chat') CHAT.add(promptKey(c));
      if (v !== 'plain-nocaveat') rows.push(meta('<local-command-caveat>Caveat</local-command-caveat>')); rows.push(P(c)); if (v === 'plain' || v === 'plain-nocaveat') rows.push(outRow(false)); if (v === 'meta') rows.push(outRow(true)); desc.push(`${by}-local(${v})`); };
    const pcmd = (by) => { const v = pick(['meta', 'meta', 'out+meta', 'tagmeta', 'meta2']); const name = `${by}cmd${++uniq}`; const c = cmdText(name); if (by === 'chat') CHAT.add(promptKey(c));
      rows.push(P(c)); if (v === 'out+meta') rows.push(outRow(false)); rows.push(meta(v === 'tagmeta' ? '<local-command-stdout>fake</local-command-stdout> do things' : 'skill text')); if (v === 'meta2') rows.push(meta('second note')); desc.push(`${by}-promptcmd(${v})`); who.add(by); };
    const plain = (by) => { const c = `${by} says ${++uniq}`; if (by === 'chat') CHAT.add(promptKey(c)); rows.push(P(c)); desc.push(`${by}-prompt`); who.add(by); };
    const steps = 3 + Math.floor(rnd() * 9);
    // A finished turn first.
    rows.push(P('old'), text(), { type: 'system', subtype: 'turn_duration' });
    for (let s = 0; s < steps; s++) {
      if (!busy) {
        const e = pick(['OL', 'CL', 'OP', 'OC', 'CP', 'CC', 'CP', 'CC']);
        if (e === 'OL') local('owner'); else if (e === 'CL') local('chat');
        else { busy = true; who = new Set(); if (e === 'OP') plain('owner'); if (e === 'CP') plain('chat'); if (e === 'OC') pcmd('owner'); if (e === 'CC') pcmd('chat'); }
      } else {
        const e = pick(split ? ['call', 'call', 'QO', 'QC', 'OLm', 'CLm', 'OCm', 'CLs', 'OLs', 'END', 'END', 'END'] : ['call', 'call', 'QO', 'QC', 'OLm', 'CLm', 'OCm', 'END', 'END', 'END']);
        if (e === 'call') { rows.push(...call()); desc.push('call'); }
        else if (e === 'CLs') { desc.push('split['); rows.push(...call(() => local('chat'))); desc.push(']'); }
        else if (e === 'OLs') { desc.push('split['); rows.push(...call(() => local('owner'))); desc.push(']'); }
        else if (e === 'QO') { rows.push(...call()); const c = `owner q ${++uniq}`; rows.push(qp(c)); who.add('owner'); desc.push('owner-queued'); }
        else if (e === 'QC') { rows.push(...call()); const c = `chat q ${++uniq}`; CHAT.add(promptKey(c)); rows.push(qp(c)); who.add('chat'); desc.push('chat-queued'); }
        else if (e === 'OLm') { local('owner'); }
        else if (e === 'CLm') { local('chat'); }
        else if (e === 'OCm') { pcmd('owner'); }
        else {
          rows.push(text()); desc.push('END');
          const raw = rows.map((r) => JSON.stringify(r)).join('\n');
          const j = turnJoins(raw), o = turnOrigin(raw);
          const deliver = o.origin === 'prompt' && j.opened_by === 'prompt' && j.prompt_keys.length > 0 && j.prompt_keys.every((k) => CHAT.has(k)) && CHAT.has(o.prompt_key) && j.joins === 0 && j.complete;
          ends++;
          const sig = desc.slice(-7).join(' > ');
          if (deliver && who.has('owner')) { if (!leaks.has(sig)) leaks.set(sig, desc.join(' > ')); }
          if (!deliver && !who.has('owner')) { losses.set(sig, (losses.get(sig) ?? 0) + 1); }
          rows.push({ type: 'system', subtype: 'turn_duration' }); busy = false; desc.push('|');
        }
      }
    }
  }
  return { ends, leaks: leaks.size, losses: losses.size };
}

test('the Stop hook fuzz (rv9), seed 7, 3000 runs: never worse than this build measured', () => {
  const r = fuzz(7, 3000, false);
  assert.equal(r.ends, 3901);
  assert.ok(r.leaks === 0, JSON.stringify(r));
  assert.ok(r.losses <= 197, JSON.stringify(r));
});

test('the Stop hook fuzz (rv9), seed 7, 3000 runs, commands inside a model message: never worse than this build measured', () => {
  const r = fuzz(7, 3000, true);
  assert.equal(r.ends, 3293);
  assert.ok(r.leaks === 0, JSON.stringify(r));
  assert.ok(r.losses <= 214, JSON.stringify(r));
});
