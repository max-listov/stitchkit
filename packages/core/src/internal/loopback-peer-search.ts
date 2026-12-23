/**
 * Finds the process that holds the client's end of a loopback connection, over the table of
 * processes that each system reads in its own way.
 */
import type { LoopbackPeer } from './local-peer';

/** The client's end of the connection: its own address and the port it is connected to. */
export interface ClientEnd {
  /** Four bytes of an IPv4 address or sixteen of an IPv6 one. */
  readonly address: readonly number[];
  readonly port: number;
  readonly serverPort: number;
}

/** The processes of one system, asked about one connection. */
export interface ProcessTable {
  /** The processes this account may look into; those started last come first where known. */
  processes(): readonly number[];
  holds(pid: number): boolean;
  parentOf(pid: number): number | undefined;
  describe(pid: number): Omit<LoopbackPeer, 'pid'>;
}

/** Four bytes of an IPv4 address or sixteen of `::1`; `undefined` for an address elsewhere. */
export function loopbackBytes(address: string): readonly number[] | undefined {
  if (address === '::1') return [...Array.from({ length: 15 }, () => 0), 1];
  const octets = address
    .replace(/^::ffff:/i, '')
    .split('.')
    .map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  const valid = octets.length === 4 && octets.every((octet) => octet <= 255);
  return valid && octets[0] === 127 ? octets : undefined;
}

/** The holder of the connection; the processes in `first` are looked at before all others. */
export function findHolder(
  table: ProcessTable,
  first: readonly number[] = [],
): LoopbackPeer | undefined {
  const holds = (pid: number) => table.holds(pid);
  let pid = first.find(holds) ?? table.processes().find(holds);
  if (pid === undefined) return undefined;
  // A child may have inherited the socket. The caller is the process that opened it.
  for (
    let up = table.parentOf(pid);
    up !== undefined && holds(up);
    up = table.parentOf(up)
  )
    pid = up;
  const described = { pid, ...table.describe(pid) };
  // The process may have ended meanwhile, and its number may belong to another one.
  return holds(pid) ? described : undefined;
}
