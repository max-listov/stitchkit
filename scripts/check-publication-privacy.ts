/**
 * The publication-privacy scan, run on every push and never memoised.
 *
 * The scan itself is not new — `publication-privacy.test.ts` has asserted the
 * same thing for a long time. What is new is *when* it runs, and that is the
 * whole defect it repairs.
 *
 * `verify` remembers a green run by the working-tree hash, and that hash is
 * taken with `git add --all .` into a scratch index — so it counts untracked
 * files. The scan reads the **real** index, so it does not see them. Those two
 * notions of "the tree" agree everywhere except one transition, which is the
 * most ordinary thing a person does:
 *
 *   1. write a new file        → hash H (the file is in it), scan cannot see it
 *   2. run the gate            → green, remembered under H
 *   3. `git add`               → contents unchanged, so the hash is still H
 *   4. push                    → memo hits, the whole suite is skipped
 *
 * The file reaches history without the local gate ever looking at it. Measured,
 * not argued: on a clone the same tree hash yields 30 findings before `git add`
 * and 31 after.
 *
 * That is how a real machine path reached a public repository in
 * `check-declarations-strict.mjs`. The scan was not blind — it was late. CI ran
 * it and went red, naming the file and line exactly. But a push to a public
 * repository publishes at the moment of the push, and CI answers afterwards, so
 * the only check that could have refused the content while refusing still meant
 * anything was the local one, and the memo had skipped it. The leak was public
 * for a day and scrubbed by hand in the next release.
 *
 * Folding the index into the memo key would fix it and cost far more than it
 * saves: `git add` would invalidate a release run and re-spend thirteen minutes
 * of heavy lanes to satisfy a check that takes a third of a second. So this
 * check leaves the memo instead, and joins the pre-push metadata gate — the
 * place this repository already reserves for cheap things that must be true
 * every time. Metadata before machinery, for the same reason.
 *
 * It sits before the profile branches, so it runs for `none`, `fast` and `full`
 * alike. The `none` profile is a tag push, which is what triggers publication to
 * npm — and an npm version is immutable, so that is the one push where a leak
 * cannot be scrubbed by the next release.
 *
 * `--worktree` scans the working tree instead of the index, and is how `lint`
 * (so `verify` and CI) runs it. Pre-push alone reported a leak after `verify`
 * was green: 0.136.0 was refused at push for four URLs with credentials that
 * were written but not yet staged when verify ran. The working tree is the set
 * the verify memo is keyed on, so this scan is safe inside the memo; the index
 * scan stays outside it, here at pre-push.
 */

import {
  inspectTrackedPublication,
  type PublicationSource,
  STITCHKIT_CONVENTIONS,
} from './publication-privacy';
import { STITCHKIT_EXEMPTIONS } from './publication-privacy-exemptions';
import {
  inspectTrackedNames,
  PRIVATE_NAME_RULE,
  PRIVATE_NAMES_CONFIG,
  readPrivateNames,
} from './publication-private-names';

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const args = process.argv.slice(2);
let worktree = false;
const commits: string[] = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--worktree') {
    worktree = true;
    continue;
  }
  if (arg === '--commit') {
    const value = args[index + 1];
    if (!value || !/^[0-9a-f]{40}$/i.test(value)) {
      throw new Error(
        `Usage: check-publication-privacy.ts [--worktree | --commit <40-hex-sha>...], invalid --commit value: ${value ?? ''}`,
      );
    }
    commits.push(value);
    index += 1;
    continue;
  }
  throw new Error(
    `Usage: check-publication-privacy.ts [--worktree | --commit <40-hex-sha>...], got ${args.join(' ')}`,
  );
}
if (worktree && commits.length > 0) {
  throw new Error('Usage: --worktree and --commit cannot be combined');
}

const uniqueCommits = [...new Set(commits)];
const sources: PublicationSource[] =
  uniqueCommits.length > 0
    ? uniqueCommits.map((commit) => ({ commit }))
    : [worktree ? 'worktree' : 'index'];
const scanned =
  uniqueCommits.length > 0
    ? `${uniqueCommits.length} pushed commit(s)`
    : worktree
      ? 'the working tree'
      : 'what git carries';

// Names have no shape: they come from a list this clone names and the repository never holds
// (`publication-private-names.ts`). A clone without one says so instead of reporting them clean.
const names = await readPrivateNames(root);
const findings = (
  await Promise.all(
    sources.map(async (source) => [
      ...(await inspectTrackedPublication({
        root,
        conventions: STITCHKIT_CONVENTIONS,
        exemptions: STITCHKIT_EXEMPTIONS,
        source,
      })),
      ...(names.kind === 'listed'
        ? await inspectTrackedNames(root, names.names, source)
        : []),
    ]),
  )
).flat();
if (names.kind === 'unconfigured')
  process.stderr.write(
    `[gate] publication privacy: private project names not checked — this clone sets no ${PRIVATE_NAMES_CONFIG}\n`,
  );

if (findings.length > 0) {
  process.stderr.write(
    `[gate] publication privacy: ${findings.length} unexplained finding(s) in ${scanned}\n`,
  );
  for (const finding of findings) {
    const where =
      finding.line === 0
        ? `${finding.file} (its path)`
        : `${finding.file}:${finding.line}`;
    process.stderr.write(`  ${where} ${finding.rule}\n`);
  }
  process.stderr.write(
    findings.every((finding) => finding.rule === PRIVATE_NAME_RULE)
      ? '  Remove it: a private project name has no allowance — write "a consuming project" or a neutral name.\n'
      : '  Remove it, or add an allowance to STITCHKIT_EXEMPTIONS in scripts/publication-privacy-exemptions.ts saying why it is not a leak.\n',
  );
  process.exit(1);
}

process.stderr.write(`[gate] publication privacy: ${scanned} is clean\n`);
