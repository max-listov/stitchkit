/** Contract words → Swift identifiers. */

/** Names Swift reads as something else even in backticks, and what `Hashable` declares itself. */
const TAKEN = new Set(['self', 'Self', 'Type', 'Protocol', 'init', 'hashValue']);
/** What a generated enum, or the `Optional` around it, already answers to. */
export const CASE_TAKEN: ReadonlySet<string> = new Set([
  'none',
  'some',
  'allCases',
  'unrecognized',
]);
const KEYWORDS = new Set(
  `associatedtype class deinit enum extension fileprivate func import inout internal let open operator
  private precedencegroup protocol public rethrows static struct subscript typealias var break case catch
  continue default defer do else fallthrough for guard if in repeat return throw switch where while Any as
  await false is nil super throws true try _`.split(/\s+/),
);

export function capital(name: string) {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function swiftString(text: string) {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\\' || char === '"') out += `\\${char}`;
    else if (
      code < 0x20 ||
      (code >= 0x7f && code < 0xa0) ||
      code === 0x2028 ||
      code === 0x2029
    )
      out += `\\u{${code.toString(16)}}`;
    else out += char;
  }
  return `"${out}"`;
}

/** Write an identifier where Swift would read a keyword. */
export function quoted(name: string) {
  return KEYWORDS.has(name) ? `\`${name}\`` : name;
}

function legal(name: string) {
  const led = /^\p{N}/u.test(name) ? `_${name}` : name;
  return TAKEN.has(led) ? `${led}_` : led;
}

/** `session.sleep-idle` → `sessionSleepIdle`; words that are already camel case keep it. */
function friendly(raw: string) {
  // `SESSION_BUSY` is two words, not two abbreviations.
  const spoken = /\p{Ll}/u.test(raw) ? raw.normalize() : raw.normalize().toLowerCase();
  const words = spoken.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const [first = 'empty', ...rest] = words;
  // `HTTPStatus` → `httpStatus`, `Ready` → `ready`.
  const head = first.replace(/^\p{Lu}[\p{Lu}\p{N}]*(?=\p{Lu}\p{Ll}|$)|^\p{Lu}/u, (run) =>
    run.toLowerCase(),
  );
  return legal(head + rest.map(capital).join(''));
}

/** A name no other raw word can produce. */
function exact(raw: string) {
  return legal(
    `x_${raw.replace(/[^A-Za-z0-9]/gu, (char) => `_${(char.codePointAt(0) ?? 0).toString(16)}_`)}`,
  );
}

/**
 * One distinct identifier per word, in the order given. A word keeps its
 * readable name unless another word of the same group reads the same in Swift;
 * those spell their characters out instead, so neither depends on the order.
 */
export function swiftNames(
  words: readonly string[],
  taken: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const uses = new Map<string, number>();
  for (const word of words) uses.set(friendly(word), (uses.get(friendly(word)) ?? 0) + 1);
  return new Map(
    words.map((word) => {
      const name = uses.get(friendly(word)) === 1 ? friendly(word) : exact(word);
      return [word, taken.has(name) ? `${name}_` : name];
    }),
  );
}

export function swiftName(word: string) {
  return friendly(word);
}

/** `sessions` → `Session`: what one entry of a list is called. */
export function typeWord(word: string, entry: boolean) {
  const name = capital(friendly(word).replace(/_$/, '')).replace(/^_/, 'N');
  if (!entry) return name;
  if (/[^aeiou]ies$/.test(name)) return `${name.slice(0, -3)}y`;
  if (/(ss|sh|ch|x)es$/.test(name)) return name.slice(0, -2);
  if (/[^sui]s$/.test(name)) return name.slice(0, -1);
  return `${name}Item`;
}

export function docComment(text: string | undefined, indent = ''): string[] {
  if (!text?.trim()) return [];
  return text
    .trim()
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) =>
      `${indent}/// ${line.replace(/\s*\p{Cc}+\s*/gu, ' ').trim()}`.trimEnd(),
    );
}
