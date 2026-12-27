import { AgentInstructionError } from './harness-instructions-io';

function invalidFrontmatter(filePath: string, reason: string, cause?: unknown): never {
  throw new AgentInstructionError('INVALID_FRONTMATTER', filePath, reason, cause);
}

function parseBlockScalar(
  header: string,
  contLines: readonly string[],
  key: string,
  filePath: string,
): string {
  const match = /^([|>])([+-]?[1-9]?|[1-9][+-]?)(?:[ \t]+#.*)?$/.exec(header);
  if (!match) {
    invalidFrontmatter(filePath, `SKILL.md has invalid block scalar header for "${key}"`);
  }
  const style = match[1] === '|' ? '|' : '>';
  const modifiers = match[2] ?? '';
  const chomp = modifiers.includes('-') ? '-' : modifiers.includes('+') ? '+' : '';
  const indentMatch = /[1-9]/.exec(modifiers);
  const explicitIndent = indentMatch ? Number(indentMatch[0]) : undefined;

  let trailingBlankCount = 0;
  let contentEnd = contLines.length;
  while (contentEnd > 0 && (contLines[contentEnd - 1] ?? '').trim().length === 0) {
    trailingBlankCount += 1;
    contentEnd -= 1;
  }
  const contentLines = contLines.slice(0, contentEnd);
  if (contentLines.length === 0) {
    invalidFrontmatter(filePath, `SKILL.md block scalar "${key}" is empty`);
  }

  let baseIndent = explicitIndent;
  if (baseIndent === undefined) {
    for (const line of contentLines) {
      if (line.trim().length === 0) continue;
      baseIndent = line.length - line.trimStart().length;
      break;
    }
  }
  if (baseIndent === undefined || baseIndent < 1) {
    invalidFrontmatter(filePath, `SKILL.md block scalar "${key}" requires indentation`);
  }

  const stripped: string[] = [];
  for (const line of contentLines) {
    if (line.trim().length === 0) {
      stripped.push(line.length > baseIndent ? line.slice(baseIndent) : '');
      continue;
    }
    const leading = line.length - line.trimStart().length;
    if (leading < baseIndent) {
      invalidFrontmatter(
        filePath,
        `SKILL.md block scalar "${key}" has line indented less than ${baseIndent} spaces`,
      );
    }
    stripped.push(line.slice(baseIndent));
  }

  let body: string;
  if (style === '|') {
    body = stripped.join('\n');
  } else {
    let folded = '';
    for (let index = 0; index < stripped.length; index += 1) {
      const current = stripped[index] ?? '';
      if (index === 0) {
        folded = current;
        continue;
      }
      const previous = stripped[index - 1] ?? '';
      const currentMoreIndented = current.length > 0 && /^[ \t]/.test(current);
      const previousMoreIndented = previous.length > 0 && /^[ \t]/.test(previous);
      if (current === '') {
        folded += '\n';
      } else if (previous === '' || currentMoreIndented || previousMoreIndented) {
        folded += `\n${current}`;
      } else {
        folded += ` ${current}`;
      }
    }
    body = folded;
  }
  return chomp === '+' ? `${body}${'\n'.repeat(trailingBlankCount + 1)}` : body;
}

function parseDoubleQuotedScalar(
  raw: string,
  contLines: readonly string[],
  key: string,
  filePath: string,
): string {
  const combined =
    contLines.length > 0
      ? [raw, ...contLines.map((line) => line.trim())].join(' ').trim()
      : raw;
  let end = -1;
  let escaped = false;
  for (let index = 1; index < combined.length; index += 1) {
    const ch = combined[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      end = index;
      break;
    }
  }
  if (end === -1) {
    invalidFrontmatter(filePath, `SKILL.md has unclosed double-quoted "${key}" metadata`);
  }
  const rest = combined.slice(end + 1).trim();
  if (rest.length > 0 && !rest.startsWith('#')) {
    invalidFrontmatter(
      filePath,
      `SKILL.md has unexpected trailing characters after quoted "${key}" metadata`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(combined.slice(0, end + 1));
  } catch (error) {
    invalidFrontmatter(
      filePath,
      `SKILL.md has invalid double-quoted "${key}" metadata`,
      error,
    );
  }
  if (typeof parsed !== 'string') {
    invalidFrontmatter(filePath, `SKILL.md has non-string "${key}" metadata`);
  }
  return parsed;
}

function parseSingleQuotedScalar(
  raw: string,
  contLines: readonly string[],
  key: string,
  filePath: string,
): string {
  const combined =
    contLines.length > 0
      ? [raw, ...contLines.map((line) => line.trim())].join(' ').trim()
      : raw;
  let end = -1;
  let value = '';
  for (let index = 1; index < combined.length; index += 1) {
    const ch = combined[index];
    if (ch === "'") {
      if (combined[index + 1] === "'") {
        value += "'";
        index += 1;
        continue;
      }
      end = index;
      break;
    }
    value += ch;
  }
  if (end === -1) {
    invalidFrontmatter(filePath, `SKILL.md has unclosed single-quoted "${key}" metadata`);
  }
  const rest = combined.slice(end + 1).trim();
  if (rest.length > 0 && !rest.startsWith('#')) {
    invalidFrontmatter(
      filePath,
      `SKILL.md has unexpected trailing characters after quoted "${key}" metadata`,
    );
  }
  return value;
}

function foldPlainLines(lines: readonly string[], key: string, filePath: string): string {
  const trimmed = lines.map((line) => line.trim());
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === '') trimmed.pop();
  while (trimmed.length > 0 && trimmed[0] === '') trimmed.shift();
  const first = trimmed[0] ?? '';
  if (!first) invalidFrontmatter(filePath, `SKILL.md "${key}" metadata is empty`);
  if (/^(?:-\s|\?\s|[[\]{}&*!%@`])/.test(first)) {
    invalidFrontmatter(
      filePath,
      `SKILL.md "${key}" metadata must be a string scalar, not "${first}"`,
    );
  }
  let result = '';
  for (let index = 0; index < trimmed.length; index += 1) {
    const current = (trimmed[index] ?? '').replace(/[ \t]+#.*$/, '').trim();
    if (index === 0) {
      result = current;
      continue;
    }
    const previous = trimmed[index - 1] ?? '';
    if (current === '') result += '\n';
    else if (previous === '') result += `\n${current}`;
    else result += ` ${current}`;
  }
  return result;
}

function parseFrontmatterScalar(
  rawValue: string,
  contLines: readonly string[],
  key: string,
  filePath: string,
): string {
  const raw = rawValue.trimEnd();
  if (raw.startsWith('|') || raw.startsWith('>')) {
    return parseBlockScalar(raw, contLines, key, filePath);
  }
  if (raw.startsWith('"')) {
    return parseDoubleQuotedScalar(raw, contLines, key, filePath);
  }
  if (raw.startsWith("'")) {
    return parseSingleQuotedScalar(raw, contLines, key, filePath);
  }
  if (raw.length === 0) {
    const nonBlank = contLines.filter((line) => line.trim().length > 0);
    const first = (nonBlank[0] ?? '').trim();
    if (!first) invalidFrontmatter(filePath, `SKILL.md "${key}" metadata is empty`);
    if (first.startsWith('"')) {
      return parseDoubleQuotedScalar(first, nonBlank.slice(1), key, filePath);
    }
    if (first.startsWith("'")) {
      return parseSingleQuotedScalar(first, nonBlank.slice(1), key, filePath);
    }
    return foldPlainLines(contLines, key, filePath);
  }
  return foldPlainLines([raw, ...contLines], key, filePath);
}

/** Parse and strictly validate YAML frontmatter of one `SKILL.md` file. */
export function parseSkillFrontmatter(
  text: string,
  expectedName: string,
  filePath: string,
): { name: string; description: string } {
  const match = /^---[ \t]*\n([\s\S]*?)\n---(?:[ \t]*\n|$)/.exec(
    text.replaceAll('\r\n', '\n'),
  );
  if (!match) {
    invalidFrontmatter(
      filePath,
      'SKILL.md requires YAML frontmatter with name and description',
    );
  }
  const fields = new Map<string, string>();
  const lines = (match[1] ?? '').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
    const header = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (!header) {
      invalidFrontmatter(
        filePath,
        `SKILL.md frontmatter has unreadable line: "${line.trim()}"`,
      );
    }
    const key = header[1] ?? '';
    const rawValue = header[2] ?? '';
    const contLines: string[] = [];
    while (index + 1 < lines.length) {
      const next = lines[index + 1] ?? '';
      // YAML lets the items of a list stand at the same indentation as its key.
      const isListItem = rawValue.trim().length === 0 && /^-(?:[ \t]|$)/.test(next);
      if (next.trim().length === 0 || /^[ \t]/.test(next) || isListItem) {
        contLines.push(next);
        index += 1;
      } else {
        break;
      }
    }
    if (key !== 'name' && key !== 'description') continue;
    if (fields.has(key)) {
      invalidFrontmatter(filePath, `SKILL.md repeats "${key}" in frontmatter`);
    }
    fields.set(key, parseFrontmatterScalar(rawValue, contLines, key, filePath));
  }
  const name = fields.get('name');
  const description = fields.get('description');
  if (
    !name ||
    !description ||
    name.trim().length === 0 ||
    description.trim().length === 0
  ) {
    invalidFrontmatter(
      filePath,
      'SKILL.md frontmatter requires non-empty name and description',
    );
  }
  if (name !== expectedName) {
    throw new AgentInstructionError(
      'SKILL_NAME_MISMATCH',
      filePath,
      `SKILL.md name "${name}" does not match folder name "${expectedName}"`,
    );
  }
  return { name, description };
}
