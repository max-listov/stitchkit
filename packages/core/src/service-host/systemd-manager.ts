/** Whether the systemd that is to keep a service is there, and starts with the machine. */
import { userInfo } from 'node:os';
import {
  SYSTEMCTL_PATH,
  type SystemdHostAdapter,
  systemdScopeArgs,
} from './systemd-inspect';
import { type SystemdScope, SystemdUnitError } from './systemd-render-shared';

const LOGINCTL_PATH = '/usr/bin/loginctl';
/** How long the manager of a user who is not logged in may take to start. */
const START_MS = 15_000;
const POLL_MS = 200;

/**
 * Answers whether the manager starts with the machine, and refuses when there is none. The manager of
 * a user starts at the login and ends with the last logout, together with its services, unless the user
 * may linger; `mayAsk` asks for that, which most systems allow a user without a password.
 */
export async function reachSystemdManager({
  adapter,
  mayAsk,
  scope,
}: {
  readonly adapter: SystemdHostAdapter;
  readonly mayAsk: boolean;
  readonly scope: SystemdScope;
}): Promise<boolean> {
  if ((await adapter.inspectPath('/run/systemd/system')).kind === 'missing')
    throw new SystemdUnitError(
      'MANAGER_UNREACHABLE',
      'systemd does not run this machine',
    );
  if (scope === 'system') return true;
  const user = userInfo().username;
  const lingers = async () =>
    (await adapter.inspectPath(`/var/lib/systemd/linger/${user}`)).kind === 'file';
  let starts = await lingers();
  if (!starts && mayAsk) {
    await adapter.runCommand(LOGINCTL_PATH, ['--no-ask-password', 'enable-linger']);
    starts = await lingers();
  }
  const deadline = adapter.now() + (mayAsk ? START_MS : 0);
  for (;;) {
    const answer = await adapter.runCommand(
      SYSTEMCTL_PATH,
      systemdScopeArgs(scope, ['show', '--no-pager', '--property=Version']),
    );
    if (answer.exitCode === 0) return starts;
    if (adapter.now() >= deadline)
      throw new SystemdUnitError(
        'MANAGER_UNREACHABLE',
        `The systemd of ${user} does not answer: ${answer.stderr.trim()}. Log in as ${user}, or run: sudo loginctl enable-linger ${user}`,
      );
    await adapter.sleep(POLL_MS);
  }
}
