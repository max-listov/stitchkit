#!/usr/bin/env bun
/**
 * Gives the owner of the site a password and writes its hash into `.env`.
 *
 * `bun run owner:password` makes a strong one and shows it once. `--stdin` takes your own
 * from the standard input, and `--print` prints the line for the environment of a server
 * in place of writing `.env`.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPasswordHasher } from 'stitchkit/server';
import { ensureLocalEnvironment } from './local-env';

const VARIABLE = 'OWNER_PASSWORD_HASH';
const SHORTEST = 12;

/** `text` with the variable set, in its own line or at the end. */
export function withVariable(text: string, name: string, value: string): string {
  const line = `${name}=${value}`;
  const own = new RegExp(`^${name}=.*$`, 'm');
  // A function, because a `$` in a plain replacement has a meaning of its own.
  return own.test(text) ? text.replace(own, () => line) : `${text.trimEnd()}\n${line}\n`;
}

export async function hashForEnvironment(password: string): Promise<string> {
  return Buffer.from(await createPasswordHasher().hash(password)).toString('base64url');
}

async function main(args: string[]): Promise<void> {
  const unknown = args.find((arg) => arg !== '--stdin' && arg !== '--print');
  if (unknown) throw new Error(`Unknown option ${unknown}: use --stdin or --print.`);

  const own = args.includes('--stdin');
  const password = own
    ? (await Bun.stdin.text()).replace(/\r?\n$/, '')
    : randomBytes(15).toString('base64url');
  if (password.length < SHORTEST)
    throw new Error(`The password needs at least ${SHORTEST} characters.`);

  const hash = await hashForEnvironment(password);
  if (!own) process.stderr.write(`The password of the owner: ${password}\n`);
  if (args.includes('--print')) {
    process.stdout.write(`${VARIABLE}=${hash}\n`);
    return;
  }
  const root = resolve(import.meta.dir, '..');
  ensureLocalEnvironment(root);
  const file = resolve(root, '.env');
  writeFileSync(file, withVariable(readFileSync(file, 'utf8'), VARIABLE, hash));
  chmodSync(file, 0o600);
  process.stderr.write(
    `${own ? '' : 'It is shown once: keep it in your password manager.\n'}Written into .env. Start the application again, then open /en/owner.\n`,
  );
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
