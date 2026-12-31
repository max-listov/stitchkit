/** Where the declarations of a large group go: the compiler gives one file to one core. */
import { createHash } from 'node:crypto';

/** Swift source of one declaration, under the name that decides its file. */
export interface NamedSource {
  readonly name: string;
  readonly source: string;
}

export interface SourcePart {
  /** Empty for a group that stays whole, else the digits that end the name of the file. */
  readonly suffix: string;
  readonly sources: readonly string[];
}

/** A file with more lines than this is split. */
export const MAX_TYPE_LINES = 2_000;

const linesOf = ({ source }: NamedSource) => source.split('\n').length + 1;

/** The digits of a name, evenly spread and the same in every contract. */
function digitsOf(name: string): string {
  return [...createHash('sha256').update(name).digest()]
    .map((byte) => byte.toString(2).padStart(8, '0'))
    .join('');
}

/**
 * Halves a group by the next digit of its names, and each half again, until every part fits. A name
 * always leads to the same place, so a new declaration changes the one file it belongs to, and splits
 * that file alone when it was full. Cut by position or by a number of files, all of them would move.
 */
export function splitSources(
  group: readonly NamedSource[],
  maxLines = MAX_TYPE_LINES,
): SourcePart[] {
  const parts: SourcePart[] = [];
  const place = (
    members: readonly (NamedSource & { digits: string })[],
    suffix: string,
  ): void => {
    if (!members.length) return;
    const lines = members.reduce((sum, member) => sum + linesOf(member), 0);
    // One declaration is never cut, however long it is.
    if (lines <= maxLines || members.length === 1) {
      parts.push({ suffix, sources: members.map(({ source }) => source) });
      return;
    }
    for (const digit of ['0', '1'])
      place(
        members.filter(({ digits }) => digits[suffix.length] === digit),
        suffix + digit,
      );
  };
  place(
    group.map((member) => ({ ...member, digits: digitsOf(member.name) })),
    '',
  );
  return parts;
}
