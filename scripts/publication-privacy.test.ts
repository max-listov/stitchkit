/**
 * Guard: this repository is public, and its boundary is anonymisation at write
 * time — consumer pain is written as a reproducible technical case, never as
 * "project X asked for it". That discipline held; nothing enforced it.
 *
 * The obvious enforcement is wrong. A gate that greps for a list of private
 * names would have to keep the list in the public repository, publishing
 * exactly what it protects. So the scanner knows no names: it matches SHAPES —
 * a home path, a fleet-style node identity, agent routing metadata, a
 * credential in a URL.
 *
 * The push scan is `tracked`, read from the index, because that is the only
 * question whose answer cannot be taken back. The working tree answers "is a
 * leak about to be written" — `bun run lint` asks it, so `verify` and CI refuse a
 * leak before it is staged — and the packed artifact answers "does a leak ship";
 * neither answers "is one already in history", and for a repository whose
 * objects are already public that is physics rather than policy. The tracked scope therefore also needs zero false positives — a red
 * check everyone has learned to skip protects nothing — which is why the
 * allowances below are granted per occurrence, with a reason, rather than by
 * widening one global list until the strict reader stops being strict.
 */
import { describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktreeTreeHash } from './gate-memo';
import { AGENT_METADATA_RULE, CYRILLIC_RULE } from './public-docs-hygiene';
import {
  applyPublicationExemptions,
  inspectPublicationText,
  inspectTrackedPublication,
  isPublicationTextPath,
  privateShapes,
  STITCHKIT_CONVENTIONS,
} from './publication-privacy';
import { STITCHKIT_EXEMPTIONS } from './publication-privacy-exemptions';
import { inspectTrackedNames } from './publication-private-names';

const ROOT = `${import.meta.dir}/..`;

function git(root: string, ...args: string[]): void {
  const result = Bun.spawnSync(['git', '-C', root, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
}

describe('the private working companion is never named here', () => {
  // Its **path** was already refused by the home-directory shapes; its bare
  // name was not, and a name is all it takes to tell a reader that a private
  // planning repository exists and what it is called.
  //
  // Every string below is BUILT from the package name rather than written out,
  // for the same reason the shape is derived rather than listed: a gate that
  // spelled the companion would be the disclosure it exists to prevent.
  const shapes = privateShapes(STITCHKIT_CONVENTIONS);
  const companion = `${STITCHKIT_CONVENTIONS.packageName}-dev`;
  const inspect = (text: string) =>
    inspectPublicationText('docs/example.md', text, { shapes });

  test('the bare name is refused, wherever it appears', () => {
    for (const text of [
      `planning lives in ${companion}`,
      `see https://github.com/owner/${companion}`,
      `clone ${companion} first`,
    ]) {
      expect(inspect(text).map((finding) => finding.rule)).toContain(
        'private working companion of this repository',
      );
    }
  });

  test('it does not fire on the package itself or on an unrelated name', () => {
    // The shape has to be narrow enough to live in a repository that says its
    // own name on almost every page.
    for (const text of [
      `install ${STITCHKIT_CONVENTIONS.packageName} from npm`,
      `import { defineContract } from '${STITCHKIT_CONVENTIONS.packageName}'`,
      'a-different-project-dev-landing is unrelated',
      'run in dev mode',
    ]) {
      expect(inspect(text)).toEqual([]);
    }
  });
});

describe('nothing private is in what git carries', () => {
  test('the scanner recognises each shape it claims to', () => {
    // Proves the shapes fire before anything is judged by their silence: a
    // scanner matching nothing would look exactly like a clean repository.
    const shapes = privateShapes(STITCHKIT_CONVENTIONS);
    const hits = (line: string): string[] =>
      shapes.filter((shape) => shape.pattern.test(line)).map((shape) => shape.rule);

    expect(hits('responsible: someone@example')).toContain(
      'agent or session routing metadata',
    );
    const linux = 'const p = "/home/realperson/work/"'; // owner-home-path: the leak this test looks for.
    const macos = 'const p = "/Users/realperson/work/"'; // owner-home-path: the leak this test looks for.
    expect(hits(linux)).toContain('non-synthetic Linux home path');
    expect(hits(macos)).toContain('non-synthetic macOS home path');
    expect(hits('measured on BOX-PROD today')).toContain(
      'private fleet-style node identity',
    );
    expect(hits('postgres://alice:hunter2@db.example/x')).toContain(
      'credential embedded in a URL',
    );
  });

  test('this repository’s own conventions are not flagged', () => {
    const shapes = privateShapes(STITCHKIT_CONVENTIONS);
    const clean = (line: string): boolean =>
      !shapes.some((shape) => shape.pattern.test(line));

    expect(clean('/home/runner/work/stitchkit/')).toBe(true);
    expect(clean('/home/example-user/project/')).toBe(true);
    expect(clean('postgresql://postgres:postgres@127.0.0.1:5432/postgres')).toBe(true);
    // A widened list would have to admit this one too, which is the argument
    // for granting allowances per occurrence instead.
    expect(clean('postgres://alice:hunter2@db.example/x')).toBe(false);
  });

  test('an allowance cannot outlive the line it was written for', () => {
    const findings = inspectPublicationText('a.md', 'measured on BOX-PROD today', {
      scope: 'tracked',
    });
    expect(() =>
      applyPublicationExemptions(findings, [
        { file: 'a.md', rule: 'private fleet-style node identity', because: 'x' },
        { file: 'gone.md', rule: 'private fleet-style node identity', because: 'stale' },
      ]),
    ).toThrow(/matched nothing/);
  });

  test('what git carries has nothing private left unexplained', async () => {
    const findings = await inspectTrackedPublication({
      root: ROOT,
      conventions: STITCHKIT_CONVENTIONS,
      exemptions: STITCHKIT_EXEMPTIONS,
    });
    expect(
      findings.map((finding) => `${finding.file}:${finding.line} ${finding.rule}`),
    ).toEqual([]);
  });
});

describe('the scan cannot be skipped by the gate memo', () => {
  /**
   * The defect this pins is not in either component. `worktreeTreeHash` takes
   * its hash with `git add --all .` into a scratch index, so it counts
   * untracked files; the scan reads the real index, so it does not. The two
   * notions of "the tree" agree everywhere except the first `git add` of a new
   * file — which changes no content, so no hash — and that is exactly the
   * moment the file first enters the scan's reach. A green run remembered
   * before it therefore answers for the push after it.
   *
   * A real machine path reached a public repository through that gap. CI caught
   * it and went red, which for a public push is a report rather than a refusal:
   * the push had already published it. The repair is that the scan no longer
   * runs inside the memo at all, and this test states the arithmetic that made
   * the repair necessary, so nobody "optimises" it back under the memo later.
   */
  test('a new file is inside the memo key and outside the scan until it is staged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchkit-privacy-memo-'));
    try {
      git(root, 'init', '--quiet');
      git(root, 'config', 'user.email', 'gate@example.invalid');
      git(root, 'config', 'user.name', 'gate');
      writeFileSync(join(root, 'kept.md'), 'nothing private here\n');
      git(root, 'add', 'kept.md');
      git(root, 'commit', '--quiet', '-m', 'base');

      const findings = async (): Promise<number> =>
        (await inspectTrackedPublication({ root, conventions: STITCHKIT_CONVENTIONS }))
          .length;

      expect(await findings()).toBe(0);

      // The leak, written but not yet staged.
      const leak = 'see /home/realperson/work/x for the layout\n'; // owner-home-path: the leak this test looks for.
      writeFileSync(join(root, 'leak.md'), leak);
      const beforeStaging = await worktreeTreeHash(root);
      expect(await findings()).toBe(0);

      git(root, 'add', 'leak.md');
      const afterStaging = await worktreeTreeHash(root);

      // The whole defect in two assertions: the key did not move, the verdict did.
      expect(afterStaging).toBe(beforeStaging);
      expect(await findings()).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the working-tree scan sees what verify is keyed on: unstaged edits and new files, not ignored ones', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchkit-privacy-worktree-'));
    try {
      git(root, 'init', '--quiet');
      git(root, 'config', 'user.email', 'gate@example.invalid');
      git(root, 'config', 'user.name', 'gate');
      writeFileSync(join(root, '.gitignore'), 'scratch.md\n');
      writeFileSync(join(root, 'kept.md'), 'nothing private here\n');
      git(root, 'add', '.gitignore', 'kept.md');
      git(root, 'commit', '--quiet', '-m', 'base');

      const scan = async (source: 'index' | 'worktree'): Promise<string[]> =>
        (
          await inspectTrackedPublication({
            root,
            conventions: STITCHKIT_CONVENTIONS,
            source,
          })
        ).map((finding) => `${finding.file}:${finding.line} ${finding.rule}`);
      const leak = 'see https://user:hunter2@db.example.invalid/x\n';

      // Ignored scratch is outside both: no clone ever sees it.
      writeFileSync(join(root, 'scratch.md'), leak);
      expect(await scan('worktree')).toEqual([]);

      // An unstaged edit and a new file: the index scan is blind, the working-tree scan is not.
      writeFileSync(join(root, 'kept.md'), leak);
      writeFileSync(join(root, 'new.md'), leak);
      expect(await scan('index')).toEqual([]);
      expect(await scan('worktree')).toEqual([
        'kept.md:1 credential embedded in a URL',
        'new.md:1 credential embedded in a URL',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the working-tree scan reads only what git add --all would carry', () => {
  test('a deleted file, a directory turned file, a FIFO and a symlink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchkit-privacy-edges-'));
    try {
      git(root, 'init', '--quiet');
      git(root, 'config', 'user.email', 'gate@example.invalid');
      git(root, 'config', 'user.name', 'gate');
      mkdirSync(join(root, 'sub'));
      writeFileSync(join(root, 'sub', 'a.md'), 'plain\n');
      writeFileSync(join(root, 'acme-chat.md'), 'plain\n');
      git(root, 'add', '.');
      git(root, 'commit', '--quiet', '-m', 'base');

      // Gone from the working tree, still listed by the index: neither is read nor named.
      rmSync(join(root, 'acme-chat.md'));
      rmSync(join(root, 'sub'), { recursive: true });
      writeFileSync(join(root, 'sub'), 'now a file\n');
      // Git stores no FIFO; reading one would block the gate.
      Bun.spawnSync(['mkfifo', join(root, 'pipe.md')]);
      // A symlink is stored as its target path, which is what is scanned.
      symlinkSync('https://user:hunter2@db.example.invalid/x', join(root, 'link.md'));

      const content = await inspectTrackedPublication({
        root,
        conventions: STITCHKIT_CONVENTIONS,
        source: 'worktree',
      });
      expect(content.map((finding) => `${finding.file} ${finding.scope}`)).toEqual([
        'link.md working-tree',
      ]);
      expect(await inspectTrackedNames(root, ['acme-chat'], 'worktree')).toEqual([]);
      // The index scan still names the staged path: the deletion is not staged yet.
      expect(
        (await inspectTrackedNames(root, ['acme-chat'], 'index')).map(
          (finding) => finding.file,
        ),
      ).toEqual(['acme-chat.md']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('bun run lint runs the working-tree scan, so verify and CI refuse an unstaged leak', () => {
    const scripts: unknown = JSON.parse(
      readFileSync(join(ROOT, 'package.json'), 'utf8'),
    ).scripts;
    const lint = String(Reflect.get(Object(scripts), 'lint'));
    expect(lint.split(' && ')).toContain('bun run lint:privacy');
    expect(String(Reflect.get(Object(scripts), 'lint:privacy'))).toBe(
      'bun scripts/check-publication-privacy.ts --worktree',
    );
  });
});

describe('public documents are English and carry no agent metadata', () => {
  const rules = (file: string, text: string): string[] =>
    inspectPublicationText(file, text, { scope: 'tracked' }).map(
      (finding) => finding.rule,
    );
  // The Cyrillic paragraph and the key are built from code points and parts so that this
  // file is not itself a document the rule would have to excuse.
  const russianParagraph = String.fromCodePoint(
    0x41f,
    0x440,
    0x438,
    0x432,
    0x435,
    0x442,
    0x20,
    0x43c,
    0x438,
    0x440,
  );
  const harnessKey = ['harness', ': Codex'].join('');

  test('a planted Cyrillic paragraph makes the gate red, and the finding names the rule', () => {
    const text = `# Guide\n\nPlain English.\n\n${russianParagraph}\n`;
    const findings = inspectPublicationText('docs/guide/example.md', text, {
      scope: 'tracked',
    });
    expect(
      findings.map((finding) => `${finding.file}:${finding.line} ${finding.rule}`),
    ).toEqual([`docs/guide/example.md:5 ${CYRILLIC_RULE}`]);
    expect(rules('docs/guide/example.md', '# Guide\n\nPlain English.\n')).toEqual([]);
  });

  test('a planted harness key in front matter makes the gate red, and the finding names the rule', () => {
    const planted = `---\ntitle: Example\nparticipants:\n  - role: authored\n    ${harnessKey}\n    model: GPT-6\n---\n\n# Example\n`;
    const findings = inspectPublicationText('docs/guide/example.md', planted, {
      scope: 'tracked',
    });
    expect(findings.map((finding) => `${finding.line} ${finding.rule}`)).toEqual([
      `3 ${AGENT_METADATA_RULE}`,
      `5 ${AGENT_METADATA_RULE}`,
      `6 ${AGENT_METADATA_RULE}`,
    ]);
    const clean = '---\ntitle: Example\nstatus: active\n---\n\n# Example\n';
    expect(rules('docs/guide/example.md', clean)).toEqual([]);
  });

  test('a code sample that names a model option is not front matter', () => {
    const text = '# Example\n\n```ts\nconst options = {\n  model: "m",\n};\n```\n';
    expect(rules('docs/guide/example.md', text)).toEqual([]);
  });

  test('a top-level participants key outside front matter is refused in generated pages', () => {
    expect(
      rules('packages/core/llms-full.txt', 'participants:\n  - role: authored\n'),
    ).toEqual([AGENT_METADATA_RULE]);
  });

  test('every text file is held to the language rule, and only a document to the metadata one', () => {
    for (const file of [
      'scripts/example.ts',
      'packages/core/tests/example.test.ts',
      'packages/create-stitchkit/template/packages/frontend/src/example.css',
      'packages/create-stitchkit/template/packages/frontend/messages/en.json',
    ])
      expect(rules(file, `// ${russianParagraph}`)).toEqual([CYRILLIC_RULE]);
    // A letter of the supplement, and the two that look Latin: a mix of alphabets is Cyrillic too.
    for (const code of [0x52f, 0x430, 0x441])
      expect(rules('scripts/example.ts', `a${String.fromCodePoint(code)}`)).toHaveLength(
        1,
      );
    // The same letter in a recorded JSON answer, escaped as the encoder wrote it.
    expect(
      rules(
        'trace.jsonl',
        JSON.stringify({ text: `\\u${'0440'}` }).replace('\\\\', '\\'),
      ),
    ).toEqual([CYRILLIC_RULE]);
    expect(rules('scripts/example.ts', 'é ß Ω 日本 🚀 \\u00e9')).toEqual([]);
    expect(rules('scripts/example.ts', `participants:\n    ${harnessKey}\n`)).toEqual([]);
  });
});

describe('recorded engine traffic is scanned', () => {
  test('a JSON Lines fixture is a publication text path, and a binary is not', () => {
    // Recorded agent traffic is kept as one JSON record per line; a scan that
    // skipped the extension would let a recorded home path or token through.
    expect(
      isPublicationTextPath(
        'packages/core/tests/fixtures/recorded/agy-1.5.14-text.jsonl',
      ),
    ).toBe(true);
    expect(isPublicationTextPath('trace.ndjson')).toBe(true);
    expect(isPublicationTextPath('packages/core/tests/fixtures/picture.png')).toBe(false);
  });

  test('commit scan catches leaks in a scratch-built candidate commit and annotated tags even while the real index stays clean', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchkit-privacy-commit-'));
    try {
      git(root, 'init', '--quiet');
      git(root, 'config', 'user.email', 'gate@example.invalid');
      git(root, 'config', 'user.name', 'gate');
      writeFileSync(join(root, 'CHANGELOG.md'), '# Clean changelog\n');
      git(root, 'add', 'CHANGELOG.md');
      git(root, 'commit', '--quiet', '-m', 'base');
      const baseSha = Bun.spawnSync(['git', '-C', root, 'rev-parse', 'HEAD'], {
        stdout: 'pipe',
      })
        .stdout.toString()
        .trim();

      // Modify CHANGELOG.md and create a candidate commit via a scratch GIT_INDEX_FILE without touching the real index.
      const leaked = 'Leaked /home/realperson/work/ and acme-chat\n'; // owner-home-path: the leak this test looks for.
      writeFileSync(join(root, 'CHANGELOG.md'), leaked);
      const scratchIndex = join(root, '.git', 'scratch-index');
      const env = { ...process.env, GIT_INDEX_FILE: scratchIndex };
      const runWithScratch = (...args: string[]): string => {
        const res = Bun.spawnSync(['git', '-C', root, ...args], {
          env,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        if (res.exitCode !== 0) throw new Error(res.stderr.toString());
        return res.stdout.toString().trim();
      };
      runWithScratch('read-tree', 'HEAD');
      runWithScratch('add', '--all');
      const tree = runWithScratch('write-tree');
      const candidateSha = runWithScratch(
        'commit-tree',
        tree,
        '-p',
        baseSha,
        '-m',
        'candidate',
      );
      git(root, 'tag', '-a', 'v9.9.9', '-m', 'annotated', candidateSha);
      const tagObjSha = Bun.spawnSync(['git', '-C', root, 'rev-parse', 'v9.9.9'], {
        stdout: 'pipe',
      })
        .stdout.toString()
        .trim();

      // The real index is still blind to the candidate commit's leak.
      expect(
        await inspectTrackedPublication({
          root,
          conventions: STITCHKIT_CONVENTIONS,
          source: 'index',
        }),
      ).toEqual([]);
      expect(await inspectTrackedNames(root, ['acme-chat'], 'index')).toEqual([]);

      // Scanning the pushed commit SHA (and annotated tag object SHA) catches both shapes and private names.
      const commitFindings = await inspectTrackedPublication({
        root,
        conventions: STITCHKIT_CONVENTIONS,
        source: { commit: candidateSha },
      });
      expect(commitFindings.map((f) => `${f.file}:${f.line} ${f.rule}`)).toEqual([
        'CHANGELOG.md:1 non-synthetic Linux home path',
      ]);
      const tagFindings = await inspectTrackedPublication({
        root,
        conventions: STITCHKIT_CONVENTIONS,
        source: { commit: tagObjSha },
      });
      expect(tagFindings.map((f) => `${f.file}:${f.line} ${f.rule}`)).toEqual([
        'CHANGELOG.md:1 non-synthetic Linux home path',
      ]);
      const nameFindings = await inspectTrackedNames(root, ['acme-chat'], {
        commit: candidateSha,
      });
      expect(nameFindings.map((f) => `${f.file}:${f.line} ${f.rule}`)).toEqual([
        'CHANGELOG.md:1 name of a private project',
      ]);

      // CLI entry `check-publication-privacy.ts --commit <sha>` passes on this tree as a commit,
      // and refuses --worktree + --commit or invalid SHA arguments. Not on HEAD: a rule added
      // today would then hold yesterday's commit to it until the next one exists.
      const repoRoot = join(import.meta.dir, '..');
      const inRepo = (...args: string[]): string => {
        const result = Bun.spawnSync(['git', '-C', repoRoot, ...args], {
          env: { ...process.env, GIT_INDEX_FILE: join(root, 'tree-index') },
          stdout: 'pipe',
          stderr: 'pipe',
        });
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
        return result.stdout.toString().trim();
      };
      inRepo('read-tree', 'HEAD');
      inRepo('add', '--all');
      const treeCommit = inRepo(
        ...['-c', 'user.name=gate', '-c', 'user.email=gate@example.invalid'],
        ...['commit-tree', inRepo('write-tree'), '-m', 'tree'],
      );
      const cli = join(import.meta.dir, 'check-publication-privacy.ts');
      const runCli = (...args: string[]) =>
        Bun.spawnSync(['bun', cli, ...args], {
          cwd: repoRoot,
          stdout: 'pipe',
          stderr: 'pipe',
        });
      expect(runCli('--commit', treeCommit).exitCode).toBe(0);
      expect(runCli('--worktree', '--commit', treeCommit).exitCode).toBe(1);
      expect(runCli('--commit', 'not-a-sha').exitCode).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    // Dozens of `git` processes one after another: under a loaded run they outlast the default 5 s.
  }, 30_000);
});
