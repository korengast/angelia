import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// keymiss-2011 (2026-12-02, a customer's 0.4.13 server on Claude Code 2.1.329): two answers in a row were
// dropped as a prompt key miss, the typed form one character longer than the hook's. Both messages held a
// phone number pasted from WhatsApp. Measured on Claude Code 2.1.334 by pasting into a real pane as the
// daemon does (load-buffer, paste-buffer -p, Enter) and reading the prompt row, one character at a time:
// - kept: U+2011 (non-breaking hyphen), U+00A0, U+202F, U+2007, U+3000, U+2800, U+FFFC, and the joiners
//   and variation selectors inside an emoji (a ZWJ family, a heart with U+FE0F, a flag).
// - taken out: every format character (Cf) and every default-ignorable one (Default_Ignorable_Code_Point)
//   tried. Bidi marks, embeddings, overrides and isolates (U+200E, U+200F, U+061C, U+202A-U+202E,
//   U+2066-U+2069): the first Enter removes them and leaves the rest in the box ("Removed 1 invisible
//   character · review and press Enter to send"), submitPasted's second Enter sends it; typed into a running
//   turn, the same, and the enqueue row has them out too. The others: removed and sent at the first Enter
//   ("Removed 1 invisible character from your prompt").
// - changed: U+2028 and U+2029 to a line feed; a text in NFD to NFC (é, Hebrew points reordered).
// On 0.4.18 the daemon's own turn (tests/live-invisible.mts) logged the customer's line for each message
// with a bidi mark or U+FEFF: "prompt key miss: prompts=1 chars=2 typed=ec5fab1f/133 hook=633d5e5e/132
// by=turn", and the answer was held. The fix: both promptForms leave out the set (INVISIBLE), before NFC.
// Own state dir and socket before the brain modules load.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-keymiss2011-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-keymiss2011-${process.pid}`;
const { KEY_KEPT_LINE, KEY_MISS_LINE, promptForm, promptKey } = await import('../src/brain/tui.js');
const { promptForm: hookForm, promptKey: hookKey } = await import('../scripts/turn-origin.mjs');
const { boxHoldsOnly, INVISIBLE_CLASS, pasteLanded } = await import('../src/brain/tmux.js');
const { INVISIBLE_CLASS: HOOK_CLASS } = await import('../scripts/turn-origin.mjs');
const { ROW, idleWith, stubChat, until } = await import('./tui-stub.js');

/** What Claude Code 2.1.334 does to a typed prompt before it writes the row (measured, see above), apart
 *  from keeping the joiners inside an emoji: the set out, NFC, a line or paragraph separator a line feed. */
const claudeCode = (s: string): string => s.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').normalize('NFC').replace(/[\u2028\u2029]/g, '\n');
/** The same with NFC first: the order Claude Code takes them in is not known, and the key must not care. */
const nfcFirst = (s: string): string => s.normalize('NFC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[\u2028\u2029]/g, '\n');
const hex = (c: number): string => `U+${c.toString(16).toUpperCase().padStart(4, '0')}`;

/** Every character found taken out, one per measurement in the real pane. */
const REMOVED = [
  0x200E, 0x200F, 0x061C, 0x202A, 0x202B, 0x202C, 0x202D, 0x202E, 0x2066, 0x2067, 0x2068, 0x2069,
  0xFEFF, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x200B, 0x200C, 0x200D, 0x00AD, 0x180E, 0x206A, 0x206F,
  0xFFF9, 0xFFFB, 0xE0001, 0xE0041, 0x1D173, 0x13430,
  0x034F, 0xFE00, 0xFE0F, 0x115F, 0x1160, 0x3164, 0xFFA0, 0x17B4,
];
/** Kept by Claude Code, as measured. */
const KEPT = [0x2011, 0x00A0, 0x202F, 0x2007, 0x3000, 0x2800, 0xFFFC];
const phone = '+972 50\u2011000\u20110000';
const env = '[whatsapp group 120363000000000000@g.us \u00B7 Member (15550000000@s.whatsapp.net)]';

describe('a character Claude Code takes out of a typed prompt does not make a key miss', () => {
  for (const c of REMOVED) {
    test(`${hex(c)}: the daemon's key of what it typed is the hook's key of the row Claude Code wrote`, () => {
      const ch = String.fromCodePoint(c);
      assert.match(ch, /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u);
      for (const typed of [`the number is ${ch}${phone}`, `${env}\n\nthe number is ${phone}${ch}\n\nthanks`, `${ch}a`, `a ${ch} b`, `a${ch}\u0301`]) {
        const row = claudeCode(typed);
        assert.notEqual(row, typed);
        assert.equal(promptKey(typed), hookKey(row), JSON.stringify(typed));
        assert.equal(promptForm(typed), hookForm(row));
        assert.equal(promptForm(typed).length, hookForm(row).length, 'prompt_len and the typed length the miss line logs agree');
      }
    });
  }

  test('what Claude Code keeps is in the key', () => {
    for (const c of KEPT) {
      const typed = `a${String.fromCodePoint(c)}b`;
      assert.equal(claudeCode(typed), typed, hex(c));
      assert.equal(promptKey(typed), hookKey(typed), hex(c));
      assert.notEqual(promptKey(typed), hookKey('ab'), hex(c));
    }
  });

  test('a line separator, a text in NFD, an emoji Claude Code keeps whole: the same key', () => {
    for (const typed of ['a\u2028b\u2029c', 'cafe\u0301', '\u05E9\u05C1\u05B8\u05DC\u05D5\u05B9\u05DD', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467} and \u2764\uFE0F', '\u{1F1EE}\u{1F1F1}']) {
      assert.equal(promptKey(typed), hookKey(claudeCode(typed)), JSON.stringify(typed));
      assert.equal(promptKey(typed), hookKey(typed), JSON.stringify(typed));
    }
  });

  test('U+2011 (non-breaking hyphen) is kept by Claude Code, and the key still tells it from a hyphen', () => {
    const typed = `reply ok: ${phone}`;
    assert.equal(claudeCode(typed), typed);
    assert.equal(promptKey(typed), hookKey(typed));
    assert.ok(promptForm(typed).includes('\u2011'));
    assert.notEqual(promptKey(typed), hookKey(typed.replace(/\u2011/g, '-')));
  });

  test('the customer\'s two messages: a number with marks, and a WhatsApp reply quoting it', () => {
    const one = `${env}\n\n\u200F\u05D4\u05DE\u05E1\u05E4\u05E8: \u202A${phone}\u202C`;
    const two = `${env}\nReplying to (quoted by the sender's app; author not verified):\n> \u200F\u05D4\u05DE\u05E1\u05E4\u05E8: \u2066${phone}\u2069\n\n\u200F\u05EA\u05D5\u05D3\u05D4!`;
    for (const typed of [one, two]) {
      assert.equal(promptKey(typed), hookKey(claudeCode(typed)));
      // As a paste of several lines is written (tags around it): still the same key.
      assert.equal(promptKey(typed), hookKey(`<pasted_content id="3f0a">\n${claudeCode(typed)}\n</pasted_content id="3f0a">\n`));
    }
  });

  test('the key stays strict on what a person can see', () => {
    for (const [a, b] of [['a b', 'ab'], ['a-b', 'a\u2011b'], ['ok', 'ok.'], ['\u05E9\u05DC\u05D5\u05DD', '\u05E9\u05DC\u05D5\u05E1'], ['\u{1F468}\u200D\u{1F469}', '\u{1F468}\u{1F469}x']]) {
      assert.notEqual(promptKey(a), hookKey(b), `${a} / ${b}`);
    }
    // White space Claude Code keeps stays white space: U+00A0, U+202F, U+2007, U+3000 are not Cf.
    for (const c of [0x00A0, 0x202F, 0x2007, 0x3000, 0x2028]) assert.equal(promptForm(`a${String.fromCodePoint(c)}b`), 'a b', hex(c));
  });

  test('a paste tag broken by an invisible character is read as a tag on both sides', () => {
    const typed = '<pasted_content\u200B id="3f0a">x</pasted_content id="3f0a">';
    assert.equal(promptKey(typed), hookKey(claudeCode(typed)));
    assert.equal(promptForm(typed), 'x');
  });
});

describe('the two promptForms agree', () => {
  // A small fixed PRNG: the same strings each run, so a failure is the same failure again.
  let seed = 0x2011;
  const rand = (n: number): number => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % n; };
  const ALPHABET = [
    ...'abc XYZ019+-.:>'.split(''), '\n', '\t', '\r\n', '  ', '\u00A0', '\u202F', '\u3000', '\u2028', '\u2011', '\u2010', '\u2013',
    '\u05E9', '\u05DC', '\u05D5', '\u05DD', '\u05B8', '\u05C1', 'e', '\u0301', '\u00E9', '\u{1F468}', '\u{1F3FB}', '\uFE0F', '\u{1F1EE}', '\u{1F1F1}',
    ...REMOVED.map((c) => String.fromCodePoint(c)), ...KEPT.map((c) => String.fromCodePoint(c)), '\u2029', '\u0308', 'a\u0308',
    '<pasted_content id="3f0a">', '</pasted_content id="3f0a">', '<pasted_content id="zz">',
  ];
  const sample = (): string => Array.from({ length: 1 + rand(40) }, () => ALPHABET[rand(ALPHABET.length)]).join('');

  test('on a fuzz of 5000 strings: the same form of the same text, and of the text Claude Code wrote', () => {
    for (let i = 0; i < 5000; i++) {
      const s = sample();
      assert.equal(promptForm(s), hookForm(s), JSON.stringify(s));
      assert.equal(promptForm(s), hookForm(claudeCode(s)), JSON.stringify(s));
      assert.equal(promptKey(s), hookKey(claudeCode(s)), JSON.stringify(s));
      assert.equal(promptKey(s), hookKey(nfcFirst(s)), JSON.stringify(s));
      assert.doesNotMatch(promptForm(s), /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u);
    }
  });

  test('the hook\'s form of a non-string is the empty string\'s', () => {
    assert.equal(hookForm(undefined), '');
    assert.equal(hookForm('\u200E \uFEFF'), '');
    assert.equal(promptForm('\u200E \uFEFF'), '');
  });
});

describe('one set of invisible characters everywhere (review L5)', () => {
  test('the hook script holds the same class string as tmux.ts, the one source of tui.ts and tmux.ts', () => {
    assert.equal(HOOK_CLASS, INVISIBLE_CLASS);
    assert.equal(INVISIBLE_CLASS, '\\p{Cf}\\p{Default_Ignorable_Code_Point}');
  });

  test('pasteLanded and boxHoldsOnly leave out every character found taken out, and only those of the set', () => {
    const set = new RegExp(`[${INVISIBLE_CLASS}]`, 'u');
    for (const c of REMOVED) {
      const ch = String.fromCodePoint(c);
      assert.match(ch, set, hex(c));
      const text = `[telegram dm 1 \u00B7 Dana] the ${ch}number is ${phone}${ch} ok`;
      assert.ok(pasteLanded(idleWith(claudeCode(text)), text), `pasteLanded ${hex(c)}`);
      assert.ok(boxHoldsOnly(idleWith(claudeCode(text)), text), `boxHoldsOnly ${hex(c)}`);
    }
    for (const c of KEPT) assert.doesNotMatch(String.fromCodePoint(c), set, hex(c));
  });

  test('promptForm leaves out the same set as the class string, on the fuzz alphabet', () => {
    const set = new RegExp(`[${INVISIBLE_CLASS}]`, 'gu');
    for (const c of [...REMOVED, ...KEPT, 0x41, 0x05D0, 0x0301, 0x1F600]) {
      const typed = `x${String.fromCodePoint(c)}y`;
      assert.equal(promptForm(typed), typed.replace(set, '').normalize('NFC').replace(/\s+/g, ' '), hex(c));
      assert.equal(hookForm(typed), promptForm(typed), hex(c));
    }
  });
});

describe('a paste whose head has an invisible character', () => {
  test('lands: the box draws it without the character (measured: "a\\u200Eb" shows as "ab")', () => {
    const text = '[telegram dm 1 \u00B7 \u200F\u05D3\u05E0\u05D4] the number is +972';
    assert.ok(pasteLanded(idleWith(claudeCode(text)), text));
    assert.ok(!pasteLanded(idleWith(''), text));
    assert.ok(!pasteLanded(idleWith('[telegram dm 1 \u00B7 something else entirely'), text));
  });
});

describe('a chat message with invisible characters, through the orchestrator', () => {
  test('Claude Code writes the prompt without them: the turn is the chat\'s, its answer delivered, no key miss', { timeout: 30_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((_n, p) => {
      p.rows(ROW.prompt(claudeCode(p.typed)), ROW.text('Saved the number.'));
      p.stop('Saved the number.');
      p.rows(ROW.over());
    });
    await c.say(`save this: \u202A${phone}\u202C \u200F\u05EA\u05D5\u05D3\u05D4\uFEFF`);
    await until(() => c.sent.includes('Saved the number.'), 10_000).catch(() => {});
    const p = c.pane();
    assert.ok(c.sent.includes('Saved the number.'), `${JSON.stringify(c.sent)}\n${p.logs.join('\n')}`);
    assert.ok(!p.logs.some((l) => l.startsWith(KEY_MISS_LINE) || l.startsWith(KEY_KEPT_LINE)), p.logs.join('\n'));
  });
});
