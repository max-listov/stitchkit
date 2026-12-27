/*
 * The text a voice reads: what a reader sees, without Markdown delimiters, link and image
 * addresses, code blocks or tables. Nothing is summarised — only what cannot be said is gone.
 */

const FENCED_BLOCK = /^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm;
const TABLE_ROW = /^[ \t]*\|.*$/gm;
const THEMATIC_BREAK = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm;
/*
 * The text comes from a model, so from anyone it reads. Each expression has one way to match a
 * character and stops at the next opening sign: an address that is never closed costs one pass.
 */
const IMAGE = /!\[[^\][]*\]\((?:<[^<>\n]*>)?[^)]*\)/g;
const LINK = /\[([^\][]+)\]\((?:<[^<>\n]*>)?[^)]*\)/g;
const REFERENCE_LINK = /\[([^\][]+)\]\[[^\][]*\]/g;
const LINK_DEFINITION = /^[ \t]{0,3}\[[^\][]+\]:[ \t]*\S+.*$/gm;
const AUTOLINK = /<(?:https?|mailto):[^<>\s]*>/g;
const BARE_URL = /\bhttps?:\/\/[^\s<>()]+/g;
const HTML_TAG = /<\/?[A-Za-z][^<>]*>/g;
const LINE_MARKER =
  /^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?)/gm;

const PAREN_SEPARATOR = new Set([',', ';', ':', ' ']);

/** After the last `)` no address can end, so nothing there is searched for one. */
function withoutAddresses(text: string, address: RegExp, kept: string): string {
  const end = text.lastIndexOf(')') + 1;
  return text.slice(0, end).replace(address, kept) + text.slice(end);
}

/**
 * Single-pass linear cleanup of empty `()` and dangling `, ; :` beside `(` or `)` left behind
 * when bare URLs or images are stripped inside parentheses.
 */
function cleanParentheses(text: string): string {
  if (!text.includes('(') && !text.includes(')')) return text;
  const out: string[] = [];
  let index = 0;
  while (index < text.length) {
    const ch = text[index] ?? '';
    if (ch === '(') {
      out.push('(');
      index += 1;
      while (index < text.length && PAREN_SEPARATOR.has(text[index] ?? '')) index += 1;
      if (text[index] === ')') {
        out.pop();
        index += 1;
      }
      continue;
    }
    if (ch === ')') {
      while (out.length > 0 && PAREN_SEPARATOR.has(out[out.length - 1] ?? '')) out.pop();
      if (out[out.length - 1] === '(') {
        out.pop();
      } else {
        out.push(')');
      }
      index += 1;
      continue;
    }
    out.push(ch);
    index += 1;
  }
  return out.join('');
}

export function speakableText(markdown: string): string {
  const prose = markdown
    .replace(FENCED_BLOCK, ' ')
    .replace(TABLE_ROW, ' ')
    .replace(THEMATIC_BREAK, ' ')
    .replace(LINK_DEFINITION, ' ');
  const cleaned = withoutAddresses(withoutAddresses(prose, IMAGE, ''), LINK, '$1')
    .replace(REFERENCE_LINK, '$1')
    .replace(AUTOLINK, '')
    .replace(BARE_URL, '')
    .replace(HTML_TAG, '')
    .replace(LINE_MARKER, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[^\p{L}\p{N}*])\*([^*\s][^*]*?)\*(?![\p{L}\p{N}*])/gu, '$1$2')
    .replace(/(^|[^\p{L}\p{N}_])_([^_\s][^_]*?)_(?![\p{L}\p{N}_])/gu, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ');
  return cleanParentheses(cleaned)
    .replace(/\s+/g, ' ')
    .replace(/ ([.,!?;:…])/g, '$1')
    .trim();
}
