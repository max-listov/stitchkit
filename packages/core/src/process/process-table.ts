import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { loadDarwinBinding } from '../internal/darwin-binding';
import { DarwinBackendError } from '../internal/darwin-binding-error';
import { errnoOf } from '../internal/errno';
import { psProgram } from '../internal/process-identity';

/** One process as the system lists it. */
export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** The session, where the system tells it: `ps` on macOS only marks who leads one. */
  readonly sid?: number;
  readonly leadsSession: boolean;
  /** As in `ps`: `R`, `S`, `T`, `Z`, and on macOS `E` for one that is exiting. */
  readonly state: string;
  /** With the pid, tells this process from a later one of the same number. */
  readonly started: string;
}

/**
 * It has ended and waits to be reaped. One that is still exiting has not: it may hold files and
 * ports for as long as the kernel keeps it.
 */
export const hasEnded = ({ state }: ProcessRow) => /^[ZX]/.test(state);

/**
 * It runs nothing any more and is still there, and no signal hurries it. `ps` puts a mark before the
 * letter: `?E`.
 */
export const isExiting = ({ state }: ProcessRow) => /^\??E/.test(state);

const PS_COLUMNS = 'pid=,ppid=,pgid=,stat=,lstart=';

/** The answer of `ps` for every process, and the pid the `ps` itself had. */
function runPs(timeoutMs: number): Promise<{ stdout: string; pid: number | undefined }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      psProgram(),
      ['-axo', PS_COLUMNS],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve({ stdout, pid: child.pid });
      },
    );
  });
}

const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*?)\s*$/;

/** Every process by `ps`, without the `ps` that listed them. */
export async function processTableByPs(timeoutMs: number): Promise<ProcessRow[]> {
  const { stdout, pid: own } = await runPs(timeoutMs);
  const rows: ProcessRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = PS_ROW.exec(line);
    if (!fields) throw new Error('Invalid process table row');
    const stat = fields[4] ?? '';
    const pid = Number(fields[1]);
    if (pid === own) continue;
    rows.push({
      pid,
      ppid: Number(fields[2]),
      pgid: Number(fields[3]),
      leadsSession: stat.includes('s'),
      state: stat,
      started: fields[5] ?? '',
    });
  }
  return rows;
}

/** One `/proc/<pid>/stat`; the name in it may hold spaces and parentheses, so fields follow the last `)`. */
export function parseProcStat(pid: number, stat: string): ProcessRow {
  // From the third field of proc(5): state, ppid, pgrp, session; the start time is the 22nd.
  const fields = stat
    .slice(stat.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/);
  const [state = '', ppid, pgid, session] = fields;
  const started = fields[19];
  if (started === undefined) throw new Error(`Invalid /proc/${pid}/stat`);
  const sid = Number(session);
  return {
    pid,
    ppid: Number(ppid),
    pgid: Number(pgid),
    sid,
    leadsSession: sid === pid,
    state,
    started,
  };
}

function processTableByProc(): ProcessRow[] {
  return readdirSync('/proc').flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      return [parseProcStat(Number(name), readFileSync(`/proc/${name}/stat`, 'utf8'))];
    } catch (error) {
      // It ended between the listing and the read.
      const code = errnoOf(error);
      if (code === 'ENOENT' || code === 'ESRCH') return [];
      throw error;
    }
  });
}

/** The kernel's own list on a Mac; `undefined` in a bundle that was built without the addon. */
function processTableByKernel(): ProcessRow[] | undefined {
  try {
    return loadDarwinBinding().processTable?.();
  } catch (error) {
    if (error instanceof DarwinBackendError) return undefined;
    throw error;
  }
}

/**
 * Every process of the machine. Neither Linux nor macOS has to start a program for it: on a busy
 * machine a `ps` alone can outlast the time a stop has.
 */
export async function readProcessTable(timeoutMs: number): Promise<ProcessRow[]> {
  if (process.platform === 'linux') return processTableByProc();
  const listed = process.platform === 'darwin' ? processTableByKernel() : undefined;
  return listed ?? processTableByPs(timeoutMs);
}
