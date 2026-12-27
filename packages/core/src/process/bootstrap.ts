// First: what it serves has to happen before any other code of the program.
import { ownRightsRefused } from './own-rights';
import { ownerLossGuardStarted } from './owner-loss-guard';
import { workRootStarted } from './work-root';

/**
 * Bootstrap the package's private process invocations before an application's own argv dispatcher.
 *
 * A single-file bundle or compiled executable (`bun build --compile`, including `--bytecode`)
 * starts itself again for package-owned jobs: the owner-loss guard of `runNativeCommand`, the
 * recorded root of work launched with `placement: { kind: 'process-root' }`, and a command with
 * `rights: 'own'`, which gives up the rights of its service first. Call this once before routing argv. `false` means the application owns this invocation and may dispatch it;
 * `true` means the package owns it and the application must skip its dispatcher. A work root
 * replaces the process with its command while this module loads, so `true` is returned for it only
 * when that command could not start. A helper that kept the rights has already ended here, whatever
 * the application does with the answer. The code of a module that is imported before this one runs
 * with them.
 */
export function bootstrapPackageProcess(): boolean {
  return ownRightsRefused() || ownerLossGuardStarted() || workRootStarted();
}
