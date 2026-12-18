/** Test helper: answers in the memory tests are written with plain headers (`=== file: x`, `=== end`); a real run
 *  asks for its marker (`=== <marker> file: x`). This puts the prompt's marker into the answer's header lines. */
export function marked(prompt: string, answer: string): string {
  const m = /=== ([0-9a-f]{8}) end/.exec(prompt)?.[1];
  return m ? answer.replace(/^=== (file:|delete:|end$)/gm, `=== ${m} $1`) : answer;
}
