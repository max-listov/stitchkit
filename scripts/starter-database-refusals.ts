import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * What a project with PostgreSQL says when it cannot have it: one sentence that names the reason
 * and the step, from the role itself, before it answers. `address` is a database that exists and
 * has had no migration.
 */
export async function proveDatabaseRefusals(input: {
  readonly generated: string;
  readonly env: Record<string, string | undefined>;
  readonly address: string;
}): Promise<void> {
  const { generated, env, address } = input;
  const at = (change: (url: URL) => void) => {
    const url = new URL(address);
    change(url);
    return url.href;
  };
  const migrations = await readdir(join(generated, 'packages/db/migrations'), {
    withFileTypes: true,
  });
  const cases: [string, RegExp][] = [
    [
      `postgresql://${['USER', 'PASSWORD'].join(':')}@127.0.0.1:5432/app`,
      /still the example/,
    ],
    // Reserved, so nothing listens on it.
    [
      at((url) => {
        url.hostname = '127.0.0.1';
        url.port = '1';
      }),
      /does not answer at 127\.0\.0\.1:1 \(ECONNREFUSED\)/,
    ],
    [
      at((url) => {
        url.pathname = '/not_created_yet';
      }),
      /has no database "not_created_yet"\. Create it: createdb not_created_yet/,
    ],
    ...(migrations.some((entry) => entry.isDirectory())
      ? [[address, /has not had .+ Run: bun run db:deploy/] satisfies [string, RegExp]]
      : []),
  ];
  await Promise.all(
    cases.map(async ([DATABASE_URL, expected]) => {
      const role = Bun.spawn(['bun', 'packages/backend/src/index.ts'], {
        cwd: generated,
        env: { ...env, DATABASE_URL },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
        killSignal: 'SIGKILL',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(role.stdout).text(),
        new Response(role.stderr).text(),
        role.exited,
      ]);
      const said = stderr.trim();
      if (exitCode !== 1 || said.includes('\n') || !expected.test(said))
        throw new Error(
          `Expected one line that matches ${expected}, received exit ${exitCode} and:\n${stdout}\n${stderr}`,
        );
    }),
  );
}
