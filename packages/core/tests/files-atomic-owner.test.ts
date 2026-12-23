import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { writeFileAtomic, writeFileAtomicSync } from '../src/entrypoints/files';
import { shaped } from './support/narrow';
import { runUnprivilegedNodeBundle, UNPRIVILEGED_ID } from './support/unprivileged';

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stitchkit-atomic-owner-')));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const forms = [
  ['async', writeFileAtomic],
  [
    'sync',
    async (...args: Parameters<typeof writeFileAtomicSync>) =>
      writeFileAtomicSync(...args),
  ],
] as const;

const stagingFilesIn = (directory: string): string[] =>
  readdirSync(directory).filter((name) => name.startsWith('.stitchkit-'));

function withUmask<T>(mask: number, fn: () => T): T {
  const previous = process.umask(mask);
  try {
    return fn();
  } finally {
    process.umask(previous);
  }
}

async function withUmaskAsync<T>(mask: number, fn: () => Promise<T>): Promise<T> {
  const previous = process.umask(mask);
  try {
    return await fn();
  } finally {
    process.umask(previous);
  }
}

describe.each(forms)(
  'writeFileAtomic owner validation and FS edge cases (%s)',
  (_form, write) => {
    test('refuses invalid owner, replace: false + preserve, and invalid mode eagerly without creating staging files', async () => {
      const target = join(dir, 'invalid-target');
      await expect(
        write(target, 'x', { replace: false, owner: 'preserve' }),
      ).rejects.toThrow(TypeError);

      for (const badOwner of [
        null,
        'other',
        true,
        42,
        [],
        {},
        { uid: 0 },
        { gid: 0 },
        { uid: -1, gid: 0 },
        { uid: 0, gid: -1 },
        { uid: 1.5, gid: 0 },
        { uid: 0, gid: 2.5 },
        { uid: Number.NaN, gid: 0 },
        { uid: 0, gid: Number.POSITIVE_INFINITY },
        { uid: 0xffff_ffff, gid: 0 },
        { uid: 0, gid: 0xffff_ffff },
        { uid: 0x1_0000_0000, gid: 0 },
        Object.create({ uid: 0, gid: 0 }),
      ]) {
        await expect(write(target, 'x', { owner: badOwner })).rejects.toThrow(TypeError);
      }

      for (const badMode of [
        null,
        '0600',
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        0x1_0000_0000,
      ]) {
        await expect(
          // @ts-expect-error a value the type refuses, handed over to see it refused at run time
          write(target, 'x', { mode: badMode, owner: 'preserve' }),
        ).rejects.toThrow(TypeError);
      }
      expect(readdirSync(dir)).toEqual([]);
    });

    test('owner: preserve creates absent targets, replaces symlinks without following, and fails cleanly on directories', async () => {
      const fresh = join(dir, 'fresh.conf');
      await write(fresh, 'created', { mode: 0o600, owner: 'preserve' });
      expect(readFileSync(fresh, 'utf8')).toBe('created');
      expect(statSync(fresh).mode & 0o777).toBe(0o600);

      const victim = join(dir, 'victim.conf');
      writeFileSync(victim, 'untouched', { mode: 0o644 });
      const link = join(dir, 'link.conf');
      symlinkSync(victim, link);
      await write(link, 'replaced', { mode: 0o600, owner: 'preserve' });
      expect(readFileSync(victim, 'utf8')).toBe('untouched');
      expect(lstatSync(link).isSymbolicLink()).toBe(false);
      expect(readFileSync(link, 'utf8')).toBe('replaced');

      // Symlink loop proves default path uses lstat (replaces loop) rather than stat (ELOOP).
      const loopA = join(dir, 'loop-a');
      const loopB = join(dir, 'loop-b');
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      await write(loopA, 'broke-loop', { mode: 0o600, owner: 'preserve' });
      expect(lstatSync(loopA).isSymbolicLink()).toBe(false);
      expect(readFileSync(loopA, 'utf8')).toBe('broke-loop');

      const occupied = join(dir, 'occupied-dir');
      mkdirSync(occupied);
      writeFileSync(join(occupied, 'child'), 'kept');
      await expect(
        write(occupied, 'x', { mode: 0o600, owner: 'preserve' }),
      ).rejects.toThrow();
      expect(readFileSync(join(occupied, 'child'), 'utf8')).toBe('kept');
      expect(stagingFilesIn(dir)).toEqual([]);
    });

    test('under umask(0o777) exact requested mode survives with owner: preserve and explicit owner', async () => {
      const selfUid = process.getuid?.() ?? 0;
      const selfGid = process.getgid?.() ?? 0;
      const targetPreserve = join(dir, 'umask-preserve');
      writeFileSync(targetPreserve, 'old');
      const targetExplicit = join(dir, 'umask-explicit');

      await withUmaskAsync(0o777, async () => {
        await write(targetPreserve, 'new-preserve', { mode: 0o640, owner: 'preserve' });
        await write(targetExplicit, 'new-explicit', {
          mode: 0o600,
          owner: { uid: selfUid, gid: selfGid },
        });
      });

      expect(statSync(targetPreserve).mode & 0o777).toBe(0o640);
      expect(statSync(targetExplicit).mode & 0o777).toBe(0o600);
      expect(stagingFilesIn(dir)).toEqual([]);
    });

    test('owner getters are read once and -0 normalizes to +0', async () => {
      let uidReads = 0;
      let gidReads = 0;
      const selfUid = process.getuid?.() ?? 0;
      const selfGid = process.getgid?.() ?? 0;
      const target = join(dir, 'getter-once');
      const owner = {
        get uid() {
          uidReads += 1;
          return selfUid === 0 ? -0 : selfUid;
        },
        get gid() {
          gidReads += 1;
          return selfGid === 0 ? -0 : selfGid;
        },
      };
      await write(target, 'ok', { mode: 0o600, owner });
      expect(uidReads).toBe(1);
      expect(gidReads).toBe(1);
      expect(readFileSync(target, 'utf8')).toBe('ok');
    });
  },
);

test('real unprivileged fchown EPERM under umask(0o777) removes staging files and preserves target', async () => {
  const workDir = join(dir, 'unpriv-eperm');
  mkdirSync(workDir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  const target = join(workDir, 'root-owned.conf');
  writeFileSync(target, 'kept-before-eperm', { mode: 0o644 });
  const isRoot = process.getuid?.() === 0;
  if (isRoot) {
    chownSync(workDir, UNPRIVILEGED_ID, UNPRIVILEGED_ID);
    chownSync(target, 0, 0);
  }
  chmodSync(target, 0o644);
  const beforeIno = statSync(target).ino;

  const probeSource = join(dir, 'eperm-probe-entry.ts');
  writeFileSync(
    probeSource,
    `
import { readdirSync } from 'node:fs';
import { writeFileAtomic, writeFileAtomicSync } from ${JSON.stringify(fileURLToPath(new URL('../src/entrypoints/files.ts', import.meta.url)))};

const target = process.argv[2];
const workDir = process.argv[3];
const checkPreserve = process.argv[4] === '1';
const cases: Array<{ name: string; run: () => Promise<void> }> = [
  { name: 'async-explicit', run: () => writeFileAtomic(target, 'overwrite', { mode: 0o600, owner: { uid: 0, gid: 0 } }) },
  { name: 'sync-explicit', run: async () => writeFileAtomicSync(target, 'overwrite', { mode: 0o600, owner: { uid: 0, gid: 0 } }) },
];
if (checkPreserve) {
  cases.push(
    { name: 'async-preserve', run: () => writeFileAtomic(target, 'overwrite', { mode: 0o600, owner: 'preserve' }) },
    { name: 'sync-preserve', run: async () => writeFileAtomicSync(target, 'overwrite', { mode: 0o600, owner: 'preserve' }) },
  );
}
const results: Array<{ name: string; code: string | null; leftover: string[] }> = [];
const prev = process.umask(0o777);
try {
  for (const item of cases) {
    let code: string | null = null;
    try {
      await item.run();
    } catch (error) {
      code = (error as { code?: string })?.code ?? null;
    }
    const leftover = readdirSync(workDir).filter((name) => name.startsWith('.stitchkit-'));
    results.push({ name: item.name, code, leftover });
  }
} finally {
  process.umask(prev);
}
console.log(JSON.stringify(results));
`,
  );

  const built = await Bun.build({
    entrypoints: [probeSource],
    outdir: dir,
    target: 'node',
    naming: 'eperm-probe.mjs',
  });
  expect(built.success).toBe(true);
  const bundlePath = join(dir, 'eperm-probe.mjs');
  const res = runUnprivilegedNodeBundle(bundlePath, [
    target,
    workDir,
    isRoot ? '1' : '0',
  ]);
  expect(res.status, res.stderr).toBe(0);
  const results = shaped(
    JSON.parse(res.stdout.trim()),
    z.array(
      z.looseObject({
        name: z.string(),
        code: z.string().nullable(),
        leftover: z.array(z.string()),
      }),
    ),
  );
  expect(results.length).toBe(isRoot ? 4 : 2);
  for (const item of results) {
    expect(item.code, item.name).toBe('EPERM');
    expect(item.leftover, item.name).toEqual([]);
  }
  expect(readFileSync(target, 'utf8')).toBe('kept-before-eperm');
  expect(statSync(target).ino).toBe(beforeIno);
  expect(stagingFilesIn(workDir)).toEqual([]);
}, 15_000);

const canRunRootCrossUid =
  process.platform === 'linux' &&
  typeof process.getuid === 'function' &&
  process.getuid() === 0;

test.if(canRunRootCrossUid)(
  'Linux root preserves non-root 0600 owner, respects setgid directories via real fstat, and enforces cross-UID idempotent checks',
  async () => {
    const extDir = mkdtempSync(join(tmpdir(), 'sk-root-owner-'));
    chmodSync(extDir, 0o755);
    const readAsNobody = (filePath: string) =>
      spawnSync(
        'node',
        [
          '-e',
          'process.stdout.write(require("node:fs").readFileSync(process.argv[1],"utf8"))',
          filePath,
        ],
        {
          uid: UNPRIVILEGED_ID,
          gid: UNPRIVILEGED_ID,
          encoding: 'utf8',
          timeout: 10_000,
        },
      );

    try {
      // 1. root -> nobody 0600 with owner: 'preserve' and explicit owner under umask(0o777)
      for (const [label, write] of forms) {
        const config = join(extDir, `node-${label}.json`);
        writeFileSync(config, '{"v":1}');
        chownSync(config, UNPRIVILEGED_ID, UNPRIVILEGED_ID);
        chmodSync(config, 0o600);

        await withUmaskAsync(0o777, () =>
          write(config, `{"v":2,"form":"${label}"}`, { mode: 0o600, owner: 'preserve' }),
        );
        const preserved = statSync(config);
        expect(preserved.uid).toBe(UNPRIVILEGED_ID);
        expect(preserved.gid).toBe(UNPRIVILEGED_ID);
        expect(preserved.mode & 0o777).toBe(0o600);
        const okRead = readAsNobody(config);
        expect(okRead.status, okRead.stderr).toBe(0);
        expect(okRead.stdout).toBe(`{"v":2,"form":"${label}"}`);

        // Explicit owner on a newly created file
        const fresh = join(extDir, `fresh-${label}.json`);
        await withUmaskAsync(0o777, () =>
          write(fresh, `{"fresh":"${label}"}`, {
            mode: 0o600,
            owner: { uid: UNPRIVILEGED_ID, gid: UNPRIVILEGED_ID },
          }),
        );
        const freshStat = statSync(fresh);
        expect(freshStat.uid).toBe(UNPRIVILEGED_ID);
        expect(freshStat.gid).toBe(UNPRIVILEGED_ID);
        expect(freshStat.mode & 0o777).toBe(0o600);
        expect(readAsNobody(fresh).status).toBe(0);

        // Negative control: without owner option, root rewrite flips owner to 0:0 and blocks nobody
        await write(config, '{"v":3}', { mode: 0o600 });
        expect(statSync(config).uid).toBe(0);
        const denied = readAsNobody(config);
        expect(denied.status).not.toBe(0);
        expect(denied.stderr).toMatch(/EACCES/);

        // Symlink to a non-root file is replaced without inheriting victim's owner (lstat, not stat)
        const foreignVictim = join(extDir, `victim-${label}.conf`);
        writeFileSync(foreignVictim, 'victim-bytes');
        chownSync(foreignVictim, UNPRIVILEGED_ID, UNPRIVILEGED_ID);
        chmodSync(foreignVictim, 0o600);
        const plantedLink = join(extDir, `planted-${label}.conf`);
        symlinkSync(foreignVictim, plantedLink);
        await write(plantedLink, 'root-owned', { mode: 0o600, owner: 'preserve' });
        expect(lstatSync(plantedLink).isSymbolicLink()).toBe(false);
        expect(statSync(plantedLink).uid).toBe(0);
        expect(statSync(plantedLink).gid).toBe(0);
        expect(readFileSync(foreignVictim, 'utf8')).toBe('victim-bytes');
      }

      // Kernel-level fchown-before-fchmod proof: setgid bit (02640) survives owner change
      const sgidModeFile = join(extDir, 'sgid-mode.conf');
      await writeFileAtomic(sgidModeFile, 'bits', {
        mode: 0o2640,
        owner: { uid: UNPRIVILEGED_ID, gid: UNPRIVILEGED_ID },
      });
      const sgidModeStat = statSync(sgidModeFile);
      expect(sgidModeStat.uid).toBe(UNPRIVILEGED_ID);
      expect(sgidModeStat.gid).toBe(UNPRIVILEGED_ID);
      expect(sgidModeStat.mode & 0o7777).toBe(0o2640);

      // 2. Real setgid (02755) directory: staging inherits dir gid (65534) despite root getgid() === 0
      const sgidDir = join(extDir, 'sgid');
      mkdirSync(sgidDir);
      chownSync(sgidDir, 0, UNPRIVILEGED_ID);
      chmodSync(sgidDir, 0o2755);
      const rootOwnedInSgid = join(sgidDir, 'root-owned.conf');
      writeFileSync(rootOwnedInSgid, 'v1', { mode: 0o600 });
      chownSync(rootOwnedInSgid, 0, 0);

      // Control without owner: new file inherits sgid group 65534
      const controlInSgid = join(sgidDir, 'control.conf');
      await writeFileAtomic(controlInSgid, 'c', { mode: 0o600 });
      expect(statSync(controlInSgid).gid).toBe(UNPRIVILEGED_ID);

      // With owner: 'preserve', fstat(fd) detects gid 65534 != 0 and fchown restores 0:0
      withUmask(0o777, () => {
        writeFileAtomicSync(rootOwnedInSgid, 'v2', { mode: 0o600, owner: 'preserve' });
      });
      const sgidAfter = statSync(rootOwnedInSgid);
      expect(sgidAfter.uid).toBe(0);
      expect(sgidAfter.gid).toBe(0);
      expect(sgidAfter.mode & 0o777).toBe(0o600);

      // 3. Hardlinked regular file keeps owner on new target without mutating the other link
      const hardA = join(extDir, 'hard-a');
      const hardB = join(extDir, 'hard-b');
      writeFileSync(hardA, 'old-hard');
      chownSync(hardA, UNPRIVILEGED_ID, UNPRIVILEGED_ID);
      chmodSync(hardA, 0o600);
      linkSync(hardA, hardB);
      await writeFileAtomic(hardA, 'new-hard', { mode: 0o600, owner: 'preserve' });
      expect(statSync(hardA).uid).toBe(UNPRIVILEGED_ID);
      expect(statSync(hardA).nlink).toBe(1);
      expect(readFileSync(hardB, 'utf8')).toBe('old-hard');

      // 4. Real cross-UID asymmetric idempotent: true check (async & sync)
      for (const [label, write] of forms) {
        const idemFile = join(extDir, `idem-cross-uid-${label}`);
        const expected = { uid: UNPRIVILEGED_ID, gid: 0 };
        await write(idemFile, 'payload', {
          replace: false,
          idempotent: true,
          mode: 0o600,
          owner: expected,
        });
        const idemIno = statSync(idemFile).ino;
        await write(idemFile, 'payload', {
          replace: false,
          idempotent: true,
          mode: 0o600,
          owner: expected,
        });
        expect(statSync(idemFile).ino).toBe(idemIno);
        await expect(
          write(idemFile, 'payload', {
            replace: false,
            idempotent: true,
            mode: 0o600,
            owner: { uid: 0, gid: UNPRIVILEGED_ID },
          }),
        ).rejects.toMatchObject({ code: 'EEXIST' });
      }

      expect(stagingFilesIn(extDir)).toEqual([]);
      expect(stagingFilesIn(sgidDir)).toEqual([]);
    } finally {
      rmSync(extDir, { recursive: true, force: true });
    }
  },
  15_000,
);
