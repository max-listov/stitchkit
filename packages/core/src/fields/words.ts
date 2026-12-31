/** When two words are one, for names of fields, keys, words of a choice and sections alike. */

/** The one form of a word: case, spaces at the ends and repeated ones, and how a letter is composed go. */
export function wordKey(word: string): string {
  return word
    .normalize('NFC')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLowerCase()
    .normalize('NFC');
}

/** Whether two words are one: `PETG` and `petg`. Two spellings of a unit, `mm` and `millimetre`, are two. */
export function sameWord(left: string, right: string): boolean {
  return wordKey(left) === wordKey(right);
}

/** How many letters are to be added, taken or changed between two words. */
function distance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, at) => at);
  for (const [at, letter] of [...left].entries()) {
    const next = [at + 1];
    for (const [to, other] of [...right].entries())
      next.push(
        Math.min(
          (row[to + 1] ?? 0) + 1,
          (next[to] ?? 0) + 1,
          (row[to] ?? 0) + (letter === other ? 0 : 1),
        ),
      );
    row = next;
  }
  return row.at(-1) ?? 0;
}

/** The known word that was meant: one or two letters off, or what others call it. */
export function nearWord(
  word: string,
  known: readonly string[],
  others: Readonly<Record<string, string>> = {},
): string | undefined {
  const asked = wordKey(word);
  const [nearest] = known
    .map((one) => ({ one, far: distance([...asked].join(''), wordKey(one)) }))
    // Two letters off in a word of two is another word.
    .filter(({ far }) => far <= 2 && far < [...asked].length)
    .sort((left, right) => left.far - right.far);
  return nearest?.one ?? (Object.hasOwn(others, asked) ? others[asked] : undefined);
}
