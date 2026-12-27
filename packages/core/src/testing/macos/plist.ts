/** Reads an XML property list, as `plutil` of a Mac would. */

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  quot: '"',
};

const unescaped = (text: string) =>
  text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, decimal, hex, name) => {
    if (decimal) return String.fromCodePoint(Number(decimal));
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    return ENTITIES[name] ?? whole;
  });

/** The value of a property list. It throws for a text that is none. */
export function parsePlist(text: string): unknown {
  const tokens = [
    ...text
      .replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/g, '')
      .matchAll(/<(\/?)(\w+)[^>]*?(\/?)>([^<]*)/g),
  ].map(([, end, name = '', empty, content = '']) => ({
    ...{ name, content },
    kind: end ? 'end' : empty ? 'empty' : 'start',
  }));
  let at = 0;
  const next = () => {
    const token = tokens[at++];
    if (!token) throw new Error('the property list ends too early');
    return token;
  };
  const skipEnd = (name: string) => {
    const token = next();
    if (token.kind !== 'end' || token.name !== name)
      throw new Error(`the property list has no </${name}> where it belongs`);
  };
  const isEnd = (name: string) => tokens[at]?.kind === 'end' && tokens[at]?.name === name;

  function value(): unknown {
    const { name, kind, content } = next();
    if (kind === 'end') throw new Error(`the property list has </${name}> alone`);
    if (name === 'true' || name === 'false') {
      if (kind === 'start') skipEnd(name);
      return name === 'true';
    }
    if (name === 'array') {
      const items: unknown[] = [];
      if (kind === 'empty') return items;
      while (!isEnd(name)) items.push(value());
      skipEnd(name);
      return items;
    }
    if (name === 'dict') {
      const entries: [string, unknown][] = [];
      if (kind === 'empty') return {};
      while (!isEnd(name)) {
        const key = next();
        if (key.name !== 'key')
          throw new Error('the property list has a value without a key');
        if (key.kind === 'start') skipEnd('key');
        entries.push([unescaped(key.content), value()]);
      }
      skipEnd(name);
      return Object.fromEntries(entries);
    }
    const text = kind === 'empty' ? '' : unescaped(content);
    if (kind === 'start') skipEnd(name);
    if (name === 'integer' || name === 'real') return Number(text);
    if (name === 'string' || name === 'date' || name === 'data') return text;
    throw new Error(`the property list has an unknown <${name}>`);
  }

  const root = next();
  if (root.name !== 'plist' || root.kind !== 'start')
    throw new Error('the file is no property list');
  const parsed = value();
  skipEnd('plist');
  return parsed;
}
