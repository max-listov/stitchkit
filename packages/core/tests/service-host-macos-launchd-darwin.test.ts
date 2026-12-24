/** What only launchd of a real Mac can say about a service. */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createMacosService } from '../src/entrypoints/service-host/macos';

const AnswerSchema = z.looseObject({
  action: z.string().optional(),
  refused: z.string().optional(),
  running: z.boolean().optional(),
  pid: z.number().nullish(),
});

describe.skipIf(process.platform !== 'darwin')('a service under launchd', () => {
  test('closes the files that it writes when it has such a umask', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchkit-launchd-'));
    const label = `com.example.stitchkit-umask-${process.pid}`;
    const serviceWith = (umask?: string) => {
      const written = join(root, `written-${umask}`);
      const service = createMacosService({
        label,
        program: {
          path: '/bin/sh',
          args: ['-c', `echo done > '${written}'; exec sleep 600`],
        },
        homeDirectory: homedir(),
        logPath: join(root, 'service.log'),
        ...(umask !== undefined && { umask }),
        ready: async () => (existsSync(written) ? 'current' : 'outdated'),
        readyTimeoutMs: 15_000,
      });
      return { service, written };
    };
    const { service: closed, written } = serviceWith('0077');
    try {
      const { plistPath } = await closed.install();
      expect(readFileSync(plistPath, 'utf8')).toMatch(
        /<key>Umask<\/key>\s*<integer>63<\/integer>/,
      );
      expect(statSync(written).mode & 0o777).toBe(0o600);
      // The same service without it: the rights come from the option and not from this Mac.
      const open = serviceWith();
      await open.service.install();
      expect(statSync(open.written).mode & 0o777).toBe(0o644);
    } finally {
      await closed.uninstall();
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);

  /** It makes an account, so only a machine of GitHub is one to run it on. */
  test.if(process.env.GITHUB_ACTIONS === 'true')(
    'of the machine runs under its own account and keeps its files from this user',
    () => {
      const account = '_stitchkitprobe';
      const home = '/private/var/stitchkit-probe';
      const sudo = (...command: string[]) =>
        spawnSync('sudo', ['-n', ...command], { encoding: 'utf8', timeout: 90_000 });
      const must = (...command: string[]) => {
        const { status, stdout, stderr } = sudo(...command);
        if (status !== 0) throw new Error(`${command.join(' ')}: ${stdout}${stderr}`);
        return stdout;
      };
      const fixture = join(import.meta.dir, 'fixtures/machine-service.ts');
      const script = `id -un > '${home}/started'; echo secret > '${home}/secret'; exec sleep 600`;
      const callOn = (program: string, call: string, as = must) =>
        AnswerSchema.parse(
          JSON.parse(as(process.execPath, fixture, call, account, home, program, script)),
        );
      try {
        // The numbers for such an account differ between versions of macOS, and the help names them.
        const help = spawnSync('/usr/sbin/sysadminctl', ['-h'], { encoding: 'utf8' });
        const [, uid] = /UID in \d+-(\d+) range/.exec(help.stderr + help.stdout) ?? [];
        if (uid === undefined) throw new Error(`no range of numbers in ${help.stderr}`);
        const named = ['-addUser', account, '-UID', String(Number(uid) - 1)];
        const added = sudo('sysadminctl', ...named, '-roleAccount', '-home', home);
        // It ends with code 0 also when it made nothing.
        if (spawnSync('id', ['-u', account]).status !== 0)
          throw new Error(`no account: ${added.stdout}${added.stderr}`);
        // This user could replace the shell there.
        const own = mkdtempSync('/tmp/stitchkit-own-');
        const copied = join(own, 'sh');
        copyFileSync('/bin/sh', copied);
        expect(callOn(copied, 'install').refused).toContain('somebody else than root');
        rmSync(own, { recursive: true });

        const mine = (command: string, ...args: string[]) =>
          spawnSync(command, args, { encoding: 'utf8', timeout: 60_000 }).stdout;
        expect(callOn('/bin/sh', 'install', mine).refused).toContain('only root');
        expect(callOn('/bin/sh', 'install')).toMatchObject({
          action: 'installed',
          running: true,
        });
        expect(must('cat', `${home}/started`).trim()).toBe(account);
        expect(must('stat', '-f', '%Su %Lp', home).trim()).toBe(`${account} 700`);
        // Everybody may see that it runs, and nobody what it keeps.
        const { running, pid } = callOn('/bin/sh', 'status', mine);
        expect(running).toBe(true);
        expect(mine('ps', '-o', 'user=', '-p', String(pid)).trim()).toStartWith(
          '_stitch',
        );
        expect(spawnSync('cat', [`${home}/secret`]).status).not.toBe(0);
      } finally {
        sudo(process.execPath, fixture, 'uninstall', account, home, '/bin/sh', script);
        sudo('dscl', '.', '-delete', `/Users/${account}`);
        sudo('rm', '-rf', home);
      }
    },
    240_000,
  );
});
