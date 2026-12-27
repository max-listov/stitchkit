/** What `createSystemdService` takes and gives. */
import type { ServiceProcesses } from './process-names';
import type { ServiceReady } from './service-readiness';
import type { SystemdHostAdapter } from './systemd-inspect';
import type { SystemdServiceUnitConfig } from './systemd-render';
import type { SystemdScope } from './systemd-render-shared';

/** Describes the service of {@link createSystemdService}. */
export interface SystemdServiceOptions {
  /** `home` is `home.service`. */
  readonly name: string;
  /**
   * What else the unit file says. `restart: 'always'`, `restartSec: 5`, `startLimitIntervalSec: 0`,
   * `timeoutStopSec: 25`, `type: 'exec'` and `wantedBy`, the target of the scope, apply where it says
   * nothing: the service comes back however long the network, or what else it needs, is away.
   */
  readonly unit: Omit<
    SystemdServiceUnitConfig,
    'scope' | 'execStart' | 'allowHomeSpecifier'
  >;
  readonly program: {
    /** Absolute path of the program, or of what runs it, such as Bun. */
    readonly path: string;
    readonly args?: readonly string[];
    /**
     * Puts the program at `path`: a call of `installProgram`. `state: 'current'` says nothing changed.
     * Leave it out when something else updates the program, and let `ready` answer `outdated` after that.
     */
    install?(path: string): Promise<{ readonly state: string }>;
  };
  /**
   * What the processes of the service are called: with `{ product: 'home', helpers: ['watcher'] }` they
   * are `home-service`, `home-watcher` and `home-guard`. The names are links to the one program and take
   * no room. They stand beside it in `<name>.programs` and are made by `install` and `restart`, so
   * whatever else replaces the program has to call one of them. For a program compiled into one file.
   */
  readonly processes?: ServiceProcesses;
  /** Default: the machine for root, and otherwise the manager of this user, which needs no root. */
  readonly scope?: SystemdScope;
  /**
   * Asks the service itself, once: `current` when it runs the installed build, `outdated` when it still
   * runs an earlier one. It rejects while the service does not answer, as `fetch` does, and is asked
   * again every 200 ms until `readyTimeoutMs`. An `outdated` one is restarted by `install`. `owns` tells it from a stranger by the PID in the answer.
   */
  readonly ready: ServiceReady;
  /**
   * Programs the service ran before, each the path in its unit. Another one is refused with
   * `FOREIGN_OWNER`, unless its file is gone.
   */
  readonly movedFrom?: readonly string[];
  /** Default 90 seconds. */
  readonly readyTimeoutMs?: number;
  /** Absolute path of the home directory. Default: the one of the current user. */
  readonly homeDirectory?: string;
  readonly adapter?: SystemdHostAdapter;
}

/** What is known about the service without asking it. */
export interface SystemdServiceStatus {
  readonly installed: boolean;
  readonly running: boolean;
  /**
   * Installed, stopped by the owner, and not left half-installed by a cut-off
   * change: the one rule shared by `install({ keepStopped: true })` and
   * `servicePart`. A crashing service waiting to restart is `false`.
   */
  readonly stopped: boolean;
  readonly pid: number | null;
  /** Why the last process ended, as systemd says it; `null` when it ended well or never ran. */
  readonly lastExit: string | null;
  /**
   * systemd starts it with the machine. A service of a user also needs `linger`, which `install` asks
   * for; without it the service ends at the last logout of the user.
   */
  readonly startsAtBoot: boolean;
  /** An installation or a restart ended before it ran again: `install` finishes that. */
  readonly unfinished: boolean;
  readonly unitPath: string;
  /** The command that shows its log. */
  readonly logCommand: string;
}

/** A systemd service, returned by `createSystemdService`. */
export interface SystemdService {
  /**
   * Installs the service or updates it, and waits until it is ready. Nothing is restarted when the unit
   * and the program are as they should be and the service answers, unless `force`. When a changed one does
   * not answer, the program and the unit from before are in their place again, and the call fails once
   * that service answers `ready` in any way or has had `readyTimeoutMs` for it. If that unit does
   * not run either, for example because its program comes back later, the unit stays, and the error has
   * `rolledBack: true` with the reason in `rollbackError`.
   *
   * With `keepStopped` a service that somebody stopped is updated and stays stopped: nobody asks it
   * whether it is ready, and the new build runs from `restart` or the next start of the machine.
   */
  install(options?: {
    force?: boolean;
    keepStopped?: boolean;
  }): Promise<
    SystemdServiceStatus & { readonly action: 'installed' | 'updated' | 'unchanged' }
  >;
  /** Starts it again as it is installed, also after `stop`, and waits until it is ready. */
  restart(): Promise<SystemdServiceStatus>;
  /** Ends it until `restart`, `install` or the next start of the machine. */
  stop(): Promise<SystemdServiceStatus>;
  /**
   * What systemd has. A service of a user is not installed in a home directory other than the one of
   * the account, unless its unit stands there, and `install` there is refused with `FOREIGN_HOME`.
   */
  status(): Promise<SystemdServiceStatus>;
  /** Whether a process is the one systemd started, or belongs to the service in another way. */
  owns(pid: number): Promise<boolean>;
  /**
   * Whether the service runs the build that is installed. `false` when something has replaced the
   * program or the unit and nobody has started the service since, and when it does not run.
   */
  isCurrent(): Promise<boolean>;
  /** Ends it and removes the unit file; `false` when there was none. */
  uninstall(): Promise<boolean>;
}
