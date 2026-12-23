import { hasInvalidXmlControlChar } from '../plist-xml';
import { MacosCodesignError } from './codesign';

/** Value parsed from an Apple XML 1.0 code-signing entitlements property list. */
export type CodesignEntitlementValue =
  | string
  | number
  | boolean
  | readonly CodesignEntitlementValue[]
  | { readonly [key: string]: CodesignEntitlementValue };

const MAX_ENTITLEMENTS_DEPTH = 32;
const XML_TAG_NAME = /^[A-Za-z_][\w:.-]*$/;
const INTEGER_TEXT = /^-?\d+$/;
const REAL_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function failEntitlements(message: string): never {
  throw new MacosCodesignError('VERIFICATION_FAILED', message);
}

function isXml10CodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function decodeXmlEntities(raw: string, allowCdataClose = false): string {
  if (!allowCdataClose && raw.includes(']]>')) {
    failEntitlements('Malformed entitlements XML: literal "]]>" outside CDATA');
  }
  let out = '';
  let cursor = 0;
  while (cursor < raw.length) {
    const amp = raw.indexOf('&', cursor);
    if (amp < 0) return out + raw.slice(cursor);
    out += raw.slice(cursor, amp);
    const semi = raw.indexOf(';', amp + 1);
    if (semi < 0)
      failEntitlements('Malformed entitlements XML: unterminated entity reference');
    const body = raw.slice(amp + 1, semi);
    if (body.startsWith('#')) {
      const hex = body.startsWith('#x');
      const digits = hex ? body.slice(2) : body.slice(1);
      if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) {
        failEntitlements(`Malformed entitlements XML: invalid numeric entity &${body};`);
      }
      const cp = Number.parseInt(digits, hex ? 16 : 10);
      if (!isXml10CodePoint(cp)) {
        failEntitlements(
          `Malformed entitlements XML: illegal XML 1.0 code point &${body};`,
        );
      }
      out += String.fromCodePoint(cp);
    } else {
      const resolved = NAMED_ENTITIES[body];
      if (resolved === undefined) {
        failEntitlements(`Malformed entitlements XML: unknown entity &${body};`);
      }
      out += resolved;
    }
    cursor = semi + 1;
  }
  return out;
}

interface ParsedTag {
  name: string;
  selfClosing: boolean;
}

class EntitlementsXmlReader {
  pos = 0;
  constructor(private readonly xml: string) {}

  skipIgnorable(allowDoctype: boolean): void {
    let sawDoctype = false;
    while (this.pos < this.xml.length) {
      const ch = this.xml[this.pos];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        this.pos += 1;
        continue;
      }
      if (this.xml.startsWith('<!--', this.pos)) {
        this.consumeComment();
        continue;
      }
      if (this.xml.startsWith('<?', this.pos)) {
        const end = this.xml.indexOf('?>', this.pos + 2);
        if (end < 0) {
          failEntitlements('Malformed entitlements XML: unclosed processing instruction');
        }
        this.pos = end + 2;
        continue;
      }
      if (this.xml.startsWith('<!DOCTYPE', this.pos)) {
        if (!allowDoctype || sawDoctype) {
          failEntitlements('Malformed entitlements XML: unexpected DOCTYPE declaration');
        }
        sawDoctype = true;
        this.consumeDoctype();
        continue;
      }
      break;
    }
  }

  private consumeComment(): void {
    const end = this.xml.indexOf('-->', this.pos + 4);
    if (end < 0) failEntitlements('Malformed entitlements XML: unclosed comment');
    const body = this.xml.slice(this.pos + 4, end);
    if (body.includes('--') || body.endsWith('-')) {
      failEntitlements('Malformed entitlements XML: invalid "--" inside comment');
    }
    this.pos = end + 3;
  }

  private consumeDoctype(): void {
    if (!/[ \t\r\n]/.test(this.xml[this.pos + 9] ?? '')) {
      failEntitlements('Malformed entitlements XML: invalid DOCTYPE declaration');
    }
    let quote: string | null = null;
    for (let i = this.pos + 10; i < this.xml.length; i += 1) {
      const ch = this.xml[i];
      if (quote !== null) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '[' || ch === '<') {
        failEntitlements(
          'Malformed entitlements XML: DTD internal subsets are forbidden',
        );
      } else if (ch === '>') {
        this.pos = i + 1;
        return;
      }
    }
    failEntitlements('Malformed entitlements XML: unclosed DOCTYPE declaration');
  }

  peekClosingTag(): string | null {
    if (!this.xml.startsWith('</', this.pos)) return null;
    const end = this.xml.indexOf('>', this.pos + 2);
    if (end < 0) failEntitlements('Malformed entitlements XML: unclosed end tag');
    const name = this.xml.slice(this.pos + 2, end).trimEnd();
    if (!XML_TAG_NAME.test(name)) {
      failEntitlements(`Malformed entitlements XML: invalid closing tag </${name}>`);
    }
    return name;
  }

  readClosingTag(expectedName: string): void {
    if (!this.xml.startsWith('</', this.pos)) {
      failEntitlements(`Malformed entitlements XML: expected </${expectedName}>`);
    }
    const end = this.xml.indexOf('>', this.pos + 2);
    if (end < 0)
      failEntitlements(`Malformed entitlements XML: unclosed </${expectedName}>`);
    const name = this.xml.slice(this.pos + 2, end).trimEnd();
    if (name !== expectedName) {
      failEntitlements(
        `Malformed entitlements XML: expected </${expectedName}>, got </${name}>`,
      );
    }
    this.pos = end + 1;
  }

  readOpenTag(): ParsedTag {
    if (
      this.xml[this.pos] !== '<' ||
      this.xml.startsWith('</', this.pos) ||
      this.xml.startsWith('<!', this.pos)
    ) {
      failEntitlements('Malformed entitlements XML: expected opening tag');
    }
    let quote: string | null = null;
    let attrStart = -1;
    let end = -1;
    for (let i = this.pos + 1; i < this.xml.length; i += 1) {
      const ch = this.xml[i];
      if (quote !== null) {
        if (ch === '<')
          failEntitlements('Malformed entitlements XML: "<" inside attribute value');
        if (ch === quote) {
          decodeXmlEntities(this.xml.slice(attrStart, i), true);
          quote = null;
          attrStart = -1;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        attrStart = i + 1;
      } else if (ch === '<') {
        failEntitlements('Malformed entitlements XML: nested "<" inside opening tag');
      } else if (ch === '>') {
        end = i;
        break;
      }
    }
    if (end < 0) failEntitlements('Malformed entitlements XML: unclosed opening tag');
    let inner = this.xml.slice(this.pos + 1, end).trimEnd();
    const selfClosing = inner.endsWith('/');
    if (selfClosing) inner = inner.slice(0, -1).trimEnd();
    const nameEnd = inner.search(/[ \t\r\n]/);
    const name = nameEnd < 0 ? inner : inner.slice(0, nameEnd);
    if (!XML_TAG_NAME.test(name)) {
      failEntitlements(`Malformed entitlements XML: invalid tag name <${name}>`);
    }
    this.pos = end + 1;
    return { name, selfClosing };
  }

  readTextUntilClose(tagName: string): string {
    let text = '';
    while (this.pos < this.xml.length) {
      if (this.xml.startsWith('</', this.pos)) {
        this.readClosingTag(tagName);
        return text;
      }
      if (this.xml.startsWith('<![CDATA[', this.pos)) {
        const end = this.xml.indexOf(']]>', this.pos + 9);
        if (end < 0)
          failEntitlements('Malformed entitlements XML: unclosed CDATA section');
        text += this.xml.slice(this.pos + 9, end);
        this.pos = end + 3;
        continue;
      }
      if (this.xml.startsWith('<!--', this.pos)) {
        this.consumeComment();
        continue;
      }
      if (this.xml[this.pos] === '<') {
        failEntitlements(
          `Malformed entitlements XML: unexpected child element inside <${tagName}>`,
        );
      }
      const nextLt = this.xml.indexOf('<', this.pos);
      if (nextLt < 0)
        failEntitlements(`Malformed entitlements XML: missing </${tagName}>`);
      text += decodeXmlEntities(this.xml.slice(this.pos, nextLt));
      this.pos = nextLt;
    }
    failEntitlements(`Malformed entitlements XML: missing </${tagName}>`);
  }

  atEnd(): boolean {
    return this.pos >= this.xml.length;
  }
}

function parseDict(
  reader: EntitlementsXmlReader,
  selfClosing: boolean,
  depth: number,
): Record<string, CodesignEntitlementValue> {
  if (depth > MAX_ENTITLEMENTS_DEPTH) {
    failEntitlements(
      `Entitlements plist nesting exceeded maximum depth (${MAX_ENTITLEMENTS_DEPTH})`,
    );
  }
  const dict: Record<string, CodesignEntitlementValue> = {};
  if (selfClosing) return dict;
  for (;;) {
    reader.skipIgnorable(false);
    if (reader.peekClosingTag() === 'dict') {
      reader.readClosingTag('dict');
      return dict;
    }
    const keyTag = reader.readOpenTag();
    if (keyTag.name !== 'key') {
      failEntitlements(
        `Malformed entitlements XML: expected <key> inside <dict>, got <${keyTag.name}>`,
      );
    }
    const key = keyTag.selfClosing ? '' : reader.readTextUntilClose('key');
    if (key.length === 0) {
      failEntitlements('Malformed entitlements XML: empty <key> inside <dict>');
    }
    if (Object.hasOwn(dict, key)) {
      failEntitlements(
        `Malformed entitlements XML: duplicate entitlement key ${JSON.stringify(key)}`,
      );
    }
    reader.skipIgnorable(false);
    const value = parseValue(reader, depth + 1);
    Object.defineProperty(dict, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
}

function parseArray(
  reader: EntitlementsXmlReader,
  selfClosing: boolean,
  depth: number,
): CodesignEntitlementValue[] {
  if (depth > MAX_ENTITLEMENTS_DEPTH) {
    failEntitlements(
      `Entitlements plist nesting exceeded maximum depth (${MAX_ENTITLEMENTS_DEPTH})`,
    );
  }
  const items: CodesignEntitlementValue[] = [];
  if (selfClosing) return items;
  for (;;) {
    reader.skipIgnorable(false);
    if (reader.peekClosingTag() === 'array') {
      reader.readClosingTag('array');
      return items;
    }
    items.push(parseValue(reader, depth + 1));
  }
}

function parseValue(
  reader: EntitlementsXmlReader,
  depth: number,
): CodesignEntitlementValue {
  const tag = reader.readOpenTag();
  switch (tag.name) {
    case 'true':
      if (!tag.selfClosing && reader.readTextUntilClose('true').length > 0) {
        failEntitlements('Malformed entitlements XML: <true> must be empty');
      }
      return true;
    case 'false':
      if (!tag.selfClosing && reader.readTextUntilClose('false').length > 0) {
        failEntitlements('Malformed entitlements XML: <false> must be empty');
      }
      return false;
    case 'string':
      return tag.selfClosing ? '' : reader.readTextUntilClose('string');
    case 'integer': {
      const text = (tag.selfClosing ? '' : reader.readTextUntilClose('integer')).trim();
      const parsed = INTEGER_TEXT.test(text) ? Number(text) : Number.NaN;
      if (!Number.isSafeInteger(parsed)) {
        failEntitlements(
          `Malformed entitlements XML: invalid <integer> value ${JSON.stringify(text)}`,
        );
      }
      return parsed === 0 ? 0 : parsed;
    }
    case 'real': {
      const text = (tag.selfClosing ? '' : reader.readTextUntilClose('real')).trim();
      const parsed = REAL_TEXT.test(text) ? Number(text) : Number.NaN;
      if (!Number.isFinite(parsed)) {
        failEntitlements(
          `Malformed entitlements XML: invalid <real> value ${JSON.stringify(text)}`,
        );
      }
      return parsed === 0 ? 0 : parsed;
    }
    case 'data':
      return (tag.selfClosing ? '' : reader.readTextUntilClose('data')).replace(
        /\s+/g,
        '',
      );
    case 'date':
      return (tag.selfClosing ? '' : reader.readTextUntilClose('date')).trim();
    case 'dict':
      return parseDict(reader, tag.selfClosing, depth);
    case 'array':
      return parseArray(reader, tag.selfClosing, depth);
    default:
      failEntitlements(`Malformed entitlements XML: unsupported element <${tag.name}>`);
  }
}

/**
 * Parse XML output emitted by `codesign -d --entitlements - --xml <target>` or
 * an Apple XML 1.0 entitlements `.plist` file into a plain dictionary.
 * Returns `{}` for empty/whitespace-only output (a signed binary with no
 * embedded entitlements) and throws `MacosCodesignError('VERIFICATION_FAILED')`
 * on malformed XML, duplicate keys, non-dict roots, or DTD internal subsets.
 */
export function parseCodesignEntitlements(
  xml: string,
): Record<string, CodesignEntitlementValue> {
  const input = xml.startsWith('\uFEFF') ? xml.slice(1) : xml;
  if (input.trim().length === 0) return {};
  if (hasInvalidXmlControlChar(input, true)) {
    failEntitlements(
      'Malformed entitlements XML: contains forbidden XML 1.0 control characters',
    );
  }
  const reader = new EntitlementsXmlReader(input);
  reader.skipIgnorable(true);
  const root = reader.readOpenTag();
  let result: Record<string, CodesignEntitlementValue>;
  if (root.name === 'dict') {
    result = parseDict(reader, root.selfClosing, 0);
  } else if (root.name === 'plist') {
    if (root.selfClosing) {
      failEntitlements(
        'Malformed entitlements XML: <plist> must contain a <dict> element',
      );
    }
    reader.skipIgnorable(false);
    const dictTag = reader.readOpenTag();
    if (dictTag.name !== 'dict') {
      failEntitlements(
        `Malformed entitlements XML: expected <dict> inside <plist>, got <${dictTag.name}>`,
      );
    }
    result = parseDict(reader, dictTag.selfClosing, 0);
    reader.skipIgnorable(false);
    reader.readClosingTag('plist');
  } else {
    failEntitlements(
      `Malformed entitlements XML: expected <plist> or <dict>, got <${root.name}>`,
    );
  }
  reader.skipIgnorable(false);
  if (!reader.atEnd()) {
    failEntitlements('Malformed entitlements XML: trailing content after root element');
  }
  return result;
}
