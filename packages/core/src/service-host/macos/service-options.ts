/** What a service is described by and what its calls answer. */
import type { LaunchdHostAdapter } from '../launchd-plist';
import type { LaunchdPlistConfig } from '../launchd-render';
import type { ServiceProcesses } from '../process-names';
import type { ServiceReady } from '../service-readiness';
import type { MacosCommandRunner } from './runner';

/** A program of another developer that a service ran as before. */
export interface MacosEarlierProgram {
  /** Absolute path, as launchd has it. */
  readonly path: string;
  /** The Team ID the program is signed with. */
  readonly teamIdentifier: string;
}

/** Options for `createMacosService`. */
export interface MacosServiceOptions {
  /** The launchd label, for example `com.example.home`. */
  readonly label: string;
  /**
   * The signed app that gives the service its name, its icon and its rights in macOS. It stands at
   * `~/.local/libexec/<name> Service.app`, out of the list of apps the person sees; see
   * `macosServiceAppPath`. Several services may share one. Left out when the program is a
   * file of its own.
   */
  readonly bundle?: {
    /** The name of the product: `Home` for `Home Service.app`. */
    readonly name: string;
    readonly identifier: string;
    /**
     * The Team ID it is signed with; it also tells an earlier place of the service from a stranger.
     * Default: the one this running program is signed with. A checkout runs under Bun, which others
     * signed, so there name it.
     */
    readonly teamIdentifier?: string | (() => Promise<string>);
    /**
     * Puts the app at `bundlePath`: a call of `installMacosApp` with `running: 'leave'` for a
     * released build, or of `ensureSignedBundle` for a checkout. `state: 'current'` says nothing
     * changed.
     */
    install(bundlePath: string): Promise<{ readonly state: string }>;
  };
  readonly program:
    | {
        /** The file name in the `Contents/MacOS` of `bundle`. */
        readonly executable: string;
        readonly args?: readonly string[];
      }
    | {
        /**
         * Absolute path of a signed program outside the app. With `bundle` the launcher of that app
         * starts it (`program: { kind: 'launcher' }` of `buildMacosApp`); without, launchd does.
         */
        readonly path: string;
        readonly args?: readonly string[];
        /**
         * Puts the program there; `state: 'current'` says nothing changed. Leave it out when
         * something else updates the program, and let `ready` answer `outdated` after that.
         */
        install?(): Promise<{ readonly state: string }>;
      }
    | {
        /**
         * Puts the program of a service with `processes` at `path`, where nothing but the service uses
         * it: a call of `installMacosProgram`. `state: 'current'` says nothing changed.
         */
        readonly install: (path: string) => Promise<{ readonly state: string }>;
        readonly args?: readonly string[];
        readonly path?: undefined;
      };
  /**
   * What the processes of the service are called in the list of processes of macOS: with
   * `{ product: 'home', helpers: ['watcher'] }` they are `home-launcher`, `home-service`,
   * `home-watcher` and `home-guard`. For a service with `bundle`, whose app `buildMacosApp` made with
   * the same `product`.
   *
   * The program stands outside every app: macOS takes a program inside one for the app, whatever it is
   * signed as, and one started there without the launcher would have the rights of the service.
   *
   * The names are links to the one program and take no room. They stand beside the app in
   * `<label>.programs` and are made by `install` and `restart`, so whatever replaces the program at a
   * `path` of its own has to call one of them.
   */
  readonly processes?: ServiceProcesses;
  /**
   * Bundle identifier of the app whose name and icon macOS shows for the service in its settings,
   * signed by the same developer. The app may be installed later or never. Default: `bundle`.
   */
  readonly associatedApp?: string;
  /**
   * Absolute paths of programs this service ran as before it had `bundle`: the person's app that
   * was the service too, or a file. `install` takes over from them when they are signed by the same
   * developer, and leaves them where they are. For a program of another developer, such as the Bun
   * that ran a script, name whose it is with `teamIdentifier`. An app with the identifier of `bundle` in another
   * place needs no mention: it is recognized, and removed after the move.
   */
  readonly movedFrom?: readonly (string | MacosEarlierProgram)[];
  /**
   * The account the service runs as, one of its own that nobody logs in with. Its files are then
   * closed to every program of the person. The service belongs to the machine: macOS starts it at
   * the start and not at a login, and only root may install, restart, stop or remove it. Needs
   * `homeDirectory`, where the service keeps its files: `install` makes it, closed to everybody
   * else. What the system calls the home of such an account is `/var/empty`.
   *
   * The app stands in `/Library/PrivilegedHelperTools`. It and a program outside it have to belong
   * to root, with every directory above them, because whoever can replace the program has the rights
   * of the account; `installMacosApp` does that with `owner: 'root'`.
   */
  readonly runAs?: string;
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * Which installation this is, when several could have the same app path: two checkouts behind one
   * launcher, for example, named by their directories. It is kept in the definition, and every call
   * refuses the service of another one with `FOREIGN_OWNER`.
   */
  readonly installation?: string;
  /**
   * What `installation` was in earlier versions of the product. A service with such a mark is this
   * one, and `install` gives it the present mark or none. `any` is for a product whose service has
   * one place on a Mac now, whatever marked it before.
   */
  readonly earlierInstallations?: 'any' | readonly string[];
  /**
   * How macOS treats the process. Without it the service runs under light limits of processor and
   * disk use; `Interactive` lifts them, for a service that has to answer a person or a device in
   * time.
   */
  readonly processType?: NonNullable<LaunchdPlistConfig['processType']>;
  /**
   * The rights a file of the service does not get, in octal: `0077` keeps what the program and its
   * own commands write to this account. Default: the one of the login, usually `0022`.
   */
  readonly umask?: string;
  /**
   * Absolute path. Default: the home directory, and `/` with `processes`: a program compiled by Bun
   * looks for a package it does not contain in the `node_modules` of this directory and those above.
   */
  readonly workingDirectory?: string;
  /** Absolute path of the file that gets the output of the program. */
  readonly logPath: string;
  /**
   * Asks the service itself, once: `current`, or `outdated` when the process runs another build than
   * the installed one, as after an edit in a checkout. It rejects while the service does not answer, as
   * `fetch` does, and is asked again every 200 ms. No answer in `readyTimeoutMs` fails the call with
   * `NOT_READY` and the last reason.
   *
   * An `outdated` service is restarted by `install`, also when nothing else has changed. After a
   * start it is asked again until the new process answers.
   *
   * A stranger can answer too, such as a program somebody started in a terminal. `owns` tells it from
   * the service by the PID in the answer, also when the launcher of a `bundle` started that process.
   */
  readonly ready: ServiceReady;
  /** Default 90 seconds. */
  readonly readyTimeoutMs?: number;
  /** Seconds the program may take to stop before launchd kills it. Default 25. */
  readonly exitTimeoutSeconds?: number;
  /** Absolute path of the home directory. Default: the one of the current user. */
  readonly homeDirectory?: string;
  readonly adapter?: LaunchdHostAdapter;
  readonly runner?: MacosCommandRunner;
}

/** When launchd starts a service that ends by itself. */
export interface MacosServiceSchedule {
  /**
   * Seconds from one start to the next. launchd starts nothing while the run before still goes on, and one
   * start for all that a sleeping Mac has missed.
   */
  readonly everySeconds: number;
  /** Also at every login, and at once after `install` and `restart`. Default `false`. */
  readonly atLoad?: boolean;
}

/**
 * Options for `createMacosService` of a program that does its work and ends, for example every hour. It
 * takes no memory in between. Nothing asks it whether it is `ready`: `install` ends when launchd has the
 * job, and what a run did is in `lastExit` of `status` and in the log.
 */
export interface MacosScheduledServiceOptions
  extends Omit<MacosServiceOptions, 'ready' | 'readyTimeoutMs'> {
  readonly schedule: MacosServiceSchedule;
}

export type AnyMacosServiceOptions = MacosServiceOptions | MacosScheduledServiceOptions;

/** What is known about the service without asking it. */
export interface MacosServiceStatus {
  /** launchd starts it when the user logs in. */
  readonly installed: boolean;
  /** Whether it has a process now. One with a `schedule` has none between two runs. */
  readonly running: boolean;
  /**
   * Installed, unloaded by the owner, and not left half-installed by a cut-off
   * change: the one rule shared by `install({ keepStopped: true })` and
   * `servicePart`. A loaded job waiting to respawn is `false`.
   */
  readonly stopped: boolean;
  readonly pid: number | null;
  /** Why the last process ended, as launchd says it; `null` when launchd says nothing. */
  readonly lastExit: string | null;
  readonly plistPath: string;
  readonly logPath: string;
  /** It still runs from an earlier place; `install` moves it. */
  readonly movePending: boolean;
  /**
   * An installation or a restart took it down and ended, by a crash or an error, before it ran again:
   * `install` finishes that. `false` for one that `stop` ended, which its owner wants stopped.
   */
  readonly unfinished: boolean;
}

/** The app of a service, as macOS sees it. */
export interface MacosServiceApp {
  readonly path: string;
  readonly installed: boolean;
  /** macOS finds it by its identifier; otherwise the service has no name there. `install` repairs it. */
  readonly registered: boolean;
  /** Other places where macOS knows an app with the same identifier. */
  readonly copies: readonly string[];
}

/** A launchd service of one user, returned by `createMacosService`. */
export interface MacosService {
  /**
   * Installs the app and the service, or updates them, and waits until it is ready. Nothing is
   * restarted when both are already as they should be and the service answers, unless `force`. One
   * that runs and does not answer for ten seconds is started again.
   *
   * When the new build does not answer in `readyTimeoutMs`, the service is as it was before: its app,
   * its program, the names of its processes and its definition, and it runs again if it ran. The call
   * fails when that one answers `ready` in any way, or has had `readyTimeoutMs` for it. What the
   * new build did to its data stays. A program that something else has replaced before the call, and a
   * service that did not run before, have nothing to go back to: the new one stays, and the error
   * says so. A service that runs from an earlier place is moved in the same way, and the app of that
   * place is removed when the new one answers.
   *
   * With `keepStopped` a service that somebody stopped is updated and stays stopped: nobody asks it
   * whether it is ready, and the new build runs from `restart` or the next login.
   */
  install(options?: {
    force?: boolean;
    keepStopped?: boolean;
  }): Promise<
    MacosServiceStatus & { readonly action: 'installed' | 'updated' | 'unchanged' }
  >;
  /**
   * Stops the process if it runs, starts it from the same definition and waits until it is ready.
   * With `processes` and a new program at `program.path` that does not answer, the names of the
   * processes stay with the program from before, and it runs again.
   */
  restart(): Promise<MacosServiceStatus>;
  /**
   * Stops the process and leaves the service installed: `restart` starts it again, and so does the
   * next login of the user.
   */
  stop(): Promise<MacosServiceStatus>;
  /**
   * What launchd has. A home directory other than the one of the account has no service unless its
   * definition stands there, and every call that would change something is refused with `FOREIGN_HOME`.
   */
  status(): Promise<MacosServiceStatus>;
  /**
   * Whether a process is the one launchd started or one that it started itself: the program behind
   * its launcher. `false` for a stranger, also when no service runs.
   */
  owns(pid: number): Promise<boolean>;
  /**
   * Whether the service runs the build that is installed. `false` when something has replaced the app
   * or the program and nobody has started the service since, and when it does not run. One with a
   * `schedule` is current when launchd has it: the next run takes what stands there.
   */
  isCurrent(): Promise<boolean>;
  /** What macOS knows about the app of `bundle`, for a check of the installation. */
  app(): Promise<MacosServiceApp>;
  /**
   * Stops and removes the service; `app: 'remove'` takes the app of `bundle` away too, unless
   * another service runs from it. Logs, data and a program that is a file of its own stay.
   * Answers `false` when there was no service. `owner: 'any'` also removes the service of another
   * installation, for one that is gone and cannot remove it itself.
   */
  uninstall(options?: {
    app?: 'keep' | 'remove';
    owner?: 'own' | 'any';
  }): Promise<boolean>;
}
