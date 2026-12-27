import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * Every repository path a guide names has to exist.
 *
 * A reader executes `ADDING_A_FEATURE.md` literally, so a file it names is either
 * there or one of those the guide itself creates: a fenced block whose first line
 * carries the path (```ts packages/shared/src/schemas/guestbook.ts) is that file.
 */
const GUIDES = ['docs/ADDING_A_FEATURE.md'];
const PATH_PATTERN = /`((?:packages|scripts|docs|e2e)\/[A-Za-z0-9_./[\]-]+)`/g;
const CREATED_PATTERN = /^```(?!diff )\w+ (\S+)$/gm;
const CHANGED_PATTERN = /^```diff (\S+)$/;

export interface GuidePathFinding {
  readonly guide: string;
  readonly line: number;
  readonly path: string;
}

export function inspectGuide(
  guide: string,
  source: string,
  exists: (path: string) => boolean,
): GuidePathFinding[] {
  const findings: GuidePathFinding[] = [];
  const created = new Set([...source.matchAll(CREATED_PATTERN)].map(([, path]) => path));
  source.split('\n').forEach((text, index) => {
    const changed = CHANGED_PATTERN.exec(text)?.[1];
    const named = [...text.matchAll(PATH_PATTERN)].map(([, path]) => path);
    for (const path of changed ? [changed] : named) {
      if (!path || created.has(path) || exists(path)) continue;
      findings.push({ guide, line: index + 1, path });
    }
  });
  return findings;
}

export async function inspectGuides(root: string): Promise<GuidePathFinding[]> {
  const findings: GuidePathFinding[] = [];
  for (const guide of GUIDES) {
    const absolute = resolve(root, guide);
    if (!existsSync(absolute)) {
      findings.push({ guide, line: 0, path: guide });
      continue;
    }
    findings.push(
      ...inspectGuide(guide, await readFile(absolute, 'utf8'), (path) =>
        existsSync(join(root, path)),
      ),
    );
  }
  return findings;
}

if (import.meta.main) {
  const findings = await inspectGuides(resolve(import.meta.dir, '..'));
  for (const { guide, line, path } of findings) {
    console.error(`${guide}:${line}: names ${path}, which does not exist`);
  }
  if (findings.length > 0) process.exit(1);
}
