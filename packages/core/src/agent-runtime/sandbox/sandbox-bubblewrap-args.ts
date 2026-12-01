import type { SandboxCommand, SandboxNetworkPolicy } from './sandbox-contract';

/**
 * Namespace and privilege flags every Bubblewrap launch — and the availability probe — starts
 * with. `--disable-userns` keeps the sandboxed process from creating a nested user namespace, in
 * which it would hold every capability again and could remount its view of the filesystem. It
 * requires `--unshare-user`, named explicitly because `--unshare-all` only tries it; a host
 * where Bubblewrap cannot do both (no user namespaces, setuid `bwrap`) fails the probe and the
 * launch instead of running a weaker sandbox.
 */
export const BUBBLEWRAP_ISOLATION_ARGS: readonly string[] = [
  '--unshare-all',
  '--unshare-user',
  '--disable-userns',
  '--die-with-parent',
  '--new-session',
  '--cap-drop',
  'ALL',
];

/** Only immutable runtime directories are exposed; host homes, /run and /etc are absent. */
export function bubblewrapArgs(input: {
  workspace: string;
  socket: string;
  command: SandboxCommand;
  network: SandboxNetworkPolicy;
}) {
  const args = [
    ...BUBBLEWRAP_ISOLATION_ARGS,
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind',
    '/lib',
    '/lib',
    '--ro-bind',
    '/lib64',
    '/lib64',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/sbin',
    '/sbin',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/run',
    '--bind',
    input.workspace,
    '/workspace',
    '--ro-bind',
    input.socket,
    '/run/stitchkit-network.sock',
    '--clearenv',
    '--setenv',
    'PATH',
    '/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/workspace',
  ];
  if (input.network === 'allow-all')
    args.push('--share-net', '--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf');
  for (const [key, value] of Object.entries(input.command.environment ?? {}))
    args.push('--setenv', key, value);
  args.push(
    '--chdir',
    input.command.cwd ?? '/workspace',
    '--',
    input.command.executable,
    ...(input.command.args ?? []),
  );
  return args;
}
