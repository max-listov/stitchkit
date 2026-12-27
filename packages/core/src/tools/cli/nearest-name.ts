/** The most names one answer offers, when several are equally near. */
const MOST = 3;
/** Nothing declared is longer, and the comparison costs the product of both lengths. */
const LONGEST = 64;

/** `topic_id`, `topic-id` and `topicId` are one name to the person who types it. */
const plain = (name: string): string => name.toLowerCase().replaceAll(/[-_]/g, '');

/** How many letters to add, drop, replace or swap with a neighbour to make one word the other. */
function typos(from: string, to: string): number {
  let beforeLast: number[] = [];
  let last = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (let i = 1; i <= from.length; i++) {
    const row = [i];
    for (let j = 1; j <= to.length; j++) {
      const same = from[i - 1] === to[j - 1];
      let cost = Math.min(
        (last[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
        (last[j - 1] ?? 0) + (same ? 0 : 1),
      );
      if (i > 1 && j > 1 && from[i - 1] === to[j - 2] && from[i - 2] === to[j - 1])
        cost = Math.min(cost, (beforeLast[j - 2] ?? 0) + 1);
      row.push(cost);
    }
    beforeLast = last;
    last = row;
  }
  return last[to.length] ?? 0;
}

/**
 * The declared names a mistyped one most likely stands for, the nearest only. Empty when none is
 * really alike: a wrong guess sends the caller further away than no guess. Alike is one name that
 * begins the other (`topic`, `topicId`), or one typo in every three letters.
 */
export function nearestNames(name: string, declared: Iterable<string>): string[] {
  const typed = plain(name);
  if (typed.length < 2 || typed.length > LONGEST) return [];
  let nearest: string[] = [];
  let least = Number.POSITIVE_INFINITY;
  for (const candidate of new Set(declared)) {
    const known = plain(candidate);
    if (known.length < 2 || known.length > LONGEST) continue;
    const shorter = Math.min(typed.length, known.length);
    const begins = shorter > 2 && (known.startsWith(typed) || typed.startsWith(known));
    const count = typos(typed, known);
    if (count > least || !(begins || count <= Math.floor(shorter / 3))) continue;
    if (count < least) nearest = [];
    least = count;
    nearest.push(candidate);
  }
  return nearest.slice(0, MOST);
}

/** `Did you mean "a" or "b"?`, for names that are near. */
export function didYouMean(names: readonly string[]): string {
  return `Did you mean ${names.map((name) => `"${name}"`).join(' or ')}?`;
}
