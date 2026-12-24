/**
 * Reads what `swiftc -dump-parse -dump-ast-format json` says about a file.
 *
 * Swift 6.4 never closes the object of a type with an attribute, such as `@MainActor () -> Void`, so
 * the answer about a file that has one is not JSON. From there on the compiler also takes lists for
 * objects and objects for lists: it names an element of a list `""`, and leaves out the name of a
 * part. Every such place is known by its brackets.
 */

const TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\],:]/g;
const TYPE = '"type_repr"';

interface Frame {
  readonly isObject: boolean;
  key: string;
  isKeyNext: boolean;
  isAttributed: boolean;
}

/** The text with what the compiler left out, and without the names it gave to elements of lists. */
export function mendCompilerAnswer(text: string): string {
  const open: Frame[] = [];
  const parts: string[] = [];
  let copied = 0;
  let unnamed = 0;
  let last = 0;
  const put = (at: number, added: string, next = at) => {
    parts.push(text.slice(copied, at), added);
    copied = next;
  };

  function begin(frame: Frame | undefined, isObject: boolean, at: number): void {
    if (frame?.isObject && frame.isKeyNext) {
      unnamed += 1;
      const isBody = text.startsWith('{"_kind":"brace_stmt"', at);
      frame.key = frame.isAttributed ? TYPE : isBody ? '"body"' : `"unnamed${unnamed}"`;
      frame.isKeyNext = false;
      put(at, `${frame.key}:`);
    }
    open.push({ isObject, key: '', isKeyNext: isObject, isAttributed: false });
  }

  function end(at: number): void {
    open.pop();
    // The type is the last part of the one with the attribute, which may be such a part itself.
    for (
      let around = open.at(-1);
      around?.isAttributed && around.key === TYPE;
      around = open.at(-1)
    ) {
      put(at + 1, '}');
      open.pop();
    }
  }

  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    const frame = open.at(-1);
    if (token === '{' || token === '[') begin(frame, token === '{', index);
    else if (token === '}' || token === ']') end(index);
    else if (token === ':') {
      if (frame?.isObject) frame.isKeyNext = false;
      else put(last, '', index + 1);
    } else if (frame?.isObject) {
      if (token === ',') frame.isKeyNext = true;
      else if (frame.isKeyNext) frame.key = token;
      else if (frame.key === '"_kind"')
        frame.isAttributed = token === '"type_attributed"';
    }
    last = index;
  }
  return parts.join('') + text.slice(copied);
}

/** The answer of the compiler, or `undefined` when it cannot be read. */
export function readCompilerAnswer(text: string): unknown {
  for (const candidate of [() => text, () => mendCompilerAnswer(text)]) {
    try {
      return JSON.parse(candidate());
    } catch {
      // Not JSON as it came; the second attempt puts in what the compiler left out.
    }
  }
  return undefined;
}
