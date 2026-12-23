/** What a machine answered about its commands, read apart from whether that is good news. */

import { withSignalDeadline } from '../internal/deadline';
import { messageOf } from '../internal/error-message';
import { randomHex } from '../internal/random-hex';
import { compareCliVersions } from '../internal/version-order';
import type { ProductMachine } from './machine';
import {
  COMMAND_ANSWER_CHARACTERS,
  type CommandToRead,
  parseReadOutput,
  readScript,
} from './machine-script';
import { createOutputTail } from './output-tail';
import { oneLine, violation } from './reason';
import { type ProductBriefStatus, ProductBriefStatusSchema } from './release';

/** What one command answered. */
export interface ProductReading {
  readonly presence: 'installed' | 'absent' | 'unknown';
  readonly version: string | null;
  readonly status: ProductBriefStatus | null;
  readonly reason: string | null;
}

/** The facts an archive is chosen by. */
export interface MachineFacts {
  readonly os: string;
  readonly arch: string;
  readonly musl: boolean;
  readonly baseline: boolean;
}

/** One run over the machine. */
export interface MachineReading {
  readonly facts: MachineFacts;
  /** The answer for a command that was asked for; any other is unknown. */
  product(id: string): ProductReading;
}

const NO_FACTS: MachineFacts = {
  os: 'unknown',
  arch: 'unknown',
  musl: false,
  baseline: false,
};
const ABSENT: ProductReading = {
  presence: 'absent',
  version: null,
  status: null,
  reason: null,
};

function unknown(reason: string): ProductReading {
  return { presence: 'unknown', version: null, status: null, reason: oneLine(reason) };
}

const ARCHITECTURES: Readonly<Record<string, string>> = {
  x86_64: 'x64',
  amd64: 'x64',
  aarch64: 'arm64',
};

/** The first exact version in what `--version` printed: `tool 1.2.0`, `v1.2.0`, `1.2.0`. */
function printedVersion(text: string): string | null {
  for (const word of text.split(/\s+/)) {
    const version = word.replace(/^v(?=\d)/, '');
    if (compareCliVersions(version, version) === 0) return version;
  }
  return null;
}

/** The brief status, or why there is none. */
function briefStatus(
  id: string,
  code: string | undefined,
  output: string,
): ProductBriefStatus | string {
  if (code === '137') return 'did not answer in time';
  if (code !== '0') return `exited ${code}`;
  let json: unknown;
  try {
    json = JSON.parse(output.trimEnd().split('\n').at(-1) ?? '');
  } catch {
    return 'did not print one line of JSON';
  }
  const status = ProductBriefStatusSchema.safeParse(json);
  if (!status.success) return `does not follow the contract: ${violation(status.error)}`;
  return status.data.tool === id ? status.data : `answers for ${status.data.tool}`;
}

function readFacts(fields: ReadonlyMap<string, string>): MachineFacts {
  const arch = fields.get('arch') ?? 'unknown';
  return {
    os: (fields.get('os') ?? 'unknown').toLowerCase(),
    arch: ARCHITECTURES[arch] ?? arch,
    musl: fields.get('libc') === 'musl',
    baseline: fields.get('cpu') === 'baseline',
  };
}

function readProduct(
  fields: ReadonlyMap<string, string>,
  { id, command, brief }: CommandToRead,
): ProductReading {
  const field = (name: string) => fields.get(`${id}.${name}`);
  if (field('absent') !== undefined) return ABSENT;
  const found = field('found');
  if (found === undefined) return unknown(`nothing was read about ${command}`);
  const status = brief
    ? briefStatus(id, field('brief-code'), field('brief-out') ?? '')
    : null;
  if (status !== null && typeof status !== 'string')
    return { presence: 'installed', version: status.version, status, reason: null };
  const why = status === null ? null : `${command} status --brief --json ${status}`;
  const version =
    field('version-code') === '0' ? printedVersion(field('version-out') ?? '') : null;
  if (version === null)
    return unknown(
      [`${found} --version named no version`, why]
        .filter((part) => part !== null)
        .join('; '),
    );
  return { presence: 'installed', version, status: null, reason: why };
}

/** Read commands of the machine in one run. Never throws for the machine's sake; an abort does. */
export async function readMachine(input: {
  readonly machine: ProductMachine;
  readonly commands: readonly CommandToRead[];
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
}): Promise<MachineReading> {
  const { machine, commands, timeoutMs, signal } = input;
  const unread = (reason: string): MachineReading => ({
    facts: NO_FACTS,
    product: () => unknown(`${machine.id} could not be read: ${reason}`),
  });
  const marker = `@${randomHex(16)}`;
  const tail = createOutputTail((commands.length + 1) * COMMAND_ANSWER_CHARACTERS);
  let exitCode: number | null;
  try {
    ({ exitCode } = await withSignalDeadline(
      timeoutMs,
      signal,
      () => new Error(`${machine.id} did not answer in ${timeoutMs} ms`),
      (deadline) =>
        machine.run({
          script: readScript(marker, commands),
          signal: deadline,
          onOutput: tail.push,
        }),
    ));
  } catch (error) {
    signal?.throwIfAborted();
    return unread(messageOf(error));
  }
  const fields = parseReadOutput(marker, tail.stdout());
  if (fields === null)
    return unread(tail.lastError() ?? `the script ended with ${exitCode}`);
  const products = new Map(
    commands.map((command) => [command.id, readProduct(fields, command)] as const),
  );
  return {
    facts: readFacts(fields),
    product: (id) => products.get(id) ?? unknown(`${id} was not read`),
  };
}
