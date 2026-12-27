/** Whose services a home directory has: systemd keeps one list for an account, whatever `HOME` says. */
import { resolve } from 'node:path';
import { ownAccountHome } from '../internal/account-home';
import type { SystemdHostAdapter } from './systemd-inspect';
import { type SystemdScope, SystemdUnitError } from './systemd-render-shared';

export function createHomeCheck({
  adapter,
  home,
  isTold,
  name,
  scope,
  unitPath,
}: {
  readonly adapter: SystemdHostAdapter;
  readonly home: string;
  /** The adapter is the caller's, and so is what it calls a home. */
  readonly isTold: boolean;
  readonly name: string;
  readonly scope: SystemdScope;
  readonly unitPath: string;
}) {
  const isForeign = () =>
    scope === 'user' && !isTold && resolve(home) !== resolve(ownAccountHome());
  return {
    assertOwnHome() {
      if (isForeign())
        throw new SystemdUnitError(
          'FOREIGN_HOME',
          `${home} is not the home directory of this account, so the service ${name} is not touched`,
        );
    },
    /** Another home without a unit never had a service, so a question about it has an answer. */
    hasNothingHere: async () =>
      isForeign() && (await adapter.readFile(unitPath)) === null,
  };
}
