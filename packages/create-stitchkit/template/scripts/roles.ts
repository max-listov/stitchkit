import { resolve } from 'node:path';
import { appDeclaration } from '@app/config/declaration';
import { terminationBudgetMs } from '@app/config/shutdown';
import { type ApplicationHandle, createApplication } from 'stitchkit/application';
import { managedSubprocessResource } from 'stitchkit/process';
import { answers, declaredRoleReadiness } from './readiness';

/**
 * The declared roles as processes of one owner: `bun run dev`, `bun run start`
 * and the acceptance gate start them here and nowhere else.
 *
 * What to run, where and how to tell that it answers comes from `project.json`,
 * so a new role is covered by declaring it. StitchKit supervises: `start()`
 * resolves when every role answers, a role that dies is started again, and none
 * outlives this process, however it ends.
 */
const root = resolve(import.meta.dir, '..');

export type RoleMode = 'development' | 'production';

export function declaredRoles(
  mode: RoleMode,
  environment: Readonly<Record<string, string | undefined>>,
): ApplicationHandle {
  const env: Record<string, string> = { NODE_ENV: mode };
  for (const [name, value] of Object.entries(environment)) {
    // `PORT` is one role's; two roles given the same one would fight for it.
    if (value !== undefined && name !== 'PORT' && name !== 'NODE_ENV') env[name] = value;
  }
  const addresses = declaredRoleReadiness(appDeclaration, environment);
  return createApplication({
    id: appDeclaration.identity.slug,
    resources: appDeclaration.roles.flatMap((role) => {
      const command = role.commands[mode];
      // A role that names no command for this mode does not run in it.
      if (!command) return [];
      const address = addresses.find((entry) => entry.name === role.name);
      return [
        managedSubprocessResource({
          id: role.name,
          command: {
            executable: command.executable,
            args: [...command.args],
            cwd: resolve(root, role.workingDirectory ?? '.'),
            env,
          },
          ...(address && {
            readiness: { probe: () => answers(address.url), timeoutMs: 120_000 },
          }),
          stop: { graceMs: terminationBudgetMs(role) },
          onOutput: ({ stream, bytes }) => {
            process[stream].write(bytes);
          },
        }),
      ];
    }),
  });
}
