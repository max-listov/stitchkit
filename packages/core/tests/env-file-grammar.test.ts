import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import dotenv from 'dotenv';
import { parseAssignments } from '../src/env/file-grammar';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const dir = mkdtempSync(join(tmpdir(), 'stitchkit-env-grammar-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Pieces the inputs are built from: every character class the parsers are known to treat differently. */
const TOKENS = [
  'A',
  'B',
  'a',
  '_',
  '1',
  '=',
  ' ',
  '  ',
  '\t',
  '#',
  ' #',
  '"',
  "'",
  '`',
  '\\',
  '\\n',
  '$',
  'x',
  'x y',
  '\n',
  '\r\n',
  '\r',
  'export ',
  'export\t',
  'export',
  ' ',
  '\f',
  '\v',
  '　',
  '​',
  '﻿',
  '__proto__',
  'A=',
  'B=',
  'A = ',
  "A='",
  'A="',
  '"\n',
  "'\n",
];

/** A deterministic generator, so a failure names an input that reproduces. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function inputs(count: number): string[] {
  const next = random(20_261_216);
  const pick = (): string => TOKENS[Math.floor(next() * TOKENS.length)] ?? '';
  const texts: string[] = [];
  for (let index = 0; index < count; index += 1) {
    // Half start as an assignment, so enough inputs are accepted to compare.
    let text = index % 2 === 0 ? (next() < 0.5 ? 'A=' : 'B = ') : '';
    const length = 1 + Math.floor(next() * 10);
    for (let piece = 0; piece < length; piece += 1) text += pick();
    texts.push(text);
  }
  return texts;
}

async function nodeReadings(texts: readonly string[]): Promise<unknown[]> {
  const node = Bun.which('node');
  if (node === null) throw new Error('node is required to compare the runtimes');
  const path = join(dir, 'inputs.json');
  writeFileSync(path, JSON.stringify(texts));
  const script =
    "const {parseEnv}=require('node:util');" +
    "const texts=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'));" +
    'process.stdout.write(JSON.stringify(texts.map((t)=>{try{return parseEnv(t)}catch{return null}})));';
  const child = Bun.spawn([node, '-e', script, path], { stdout: 'pipe', stderr: 'pipe' });
  trackProcess(child.pid);
  const [stdout, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  expect(exitCode).toBe(0);
  return JSON.parse(stdout);
}

function plain(record: object): Record<string, string> {
  return JSON.parse(JSON.stringify(record));
}

describe('the environment file grammar', () => {
  test('every input it accepts, Bun, Node and dotenv read the same way', async () => {
    const texts = inputs(40_000);
    const node = await nodeReadings(texts);
    const disagreements: string[] = [];
    let accepted = 0;
    texts.forEach((text, index) => {
      const ours = parseAssignments(text);
      if (!ours.ok) return;
      accepted += 1;
      const readings = {
        bun: parseEnv(text),
        node: node[index],
        dotenv: dotenv.parse(text),
      };
      for (const [reader, reading] of Object.entries(readings)) {
        if (Bun.deepEquals(plain(reading ?? {}), plain(ours.values))) continue;
        disagreements.push(`${reader}: ${JSON.stringify(text)}`);
      }
    });
    expect(disagreements.slice(0, 10)).toEqual([]);
    // The comparison means something only over enough accepted inputs.
    expect(accepted).toBeGreaterThan(5_000);
  });

  test('a refusal names the line and never repeats the text of a value', () => {
    for (const text of inputs(20_000)) {
      const ours = parseAssignments(`SECRET_WORD_LINE=1\n${text}`);
      if (ours.ok) continue;
      expect(ours.line).toBeGreaterThan(0);
      expect(ours.message).not.toContain('x y');
      expect(ours.message).not.toContain('$');
    }
  });
});
