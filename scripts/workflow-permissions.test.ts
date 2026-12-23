import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CI_AGGREGATE_JOB_NAMES } from './ci-retry';

const root = join(import.meta.dir, '..');
const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
const release = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
const retry = readFileSync(join(root, '.github/workflows/ci-retry.yml'), 'utf8');
const load = readFileSync(join(root, '.github/workflows/load.yml'), 'utf8');

function section(name: string, next?: string): string {
  const start = ci.indexOf(`\n  ${name}:\n`);
  const end = next ? ci.indexOf(`\n  ${next}:\n`, start + 1) : ci.length;
  return start === -1 ? '' : ci.slice(start, end === -1 ? ci.length : end);
}

describe('workflow trust boundary', () => {
  test('id-token: write exists ONLY in the release publish job behind the environment', () => {
    expect(ci).not.toContain('id-token');
    expect(release.match(/id-token:\s*write/g)).toHaveLength(1);
    expect(release).toContain('environment: npm-production');
  });

  test('every third-party action is pinned to a full commit SHA', () => {
    for (const source of [ci, release, retry, load]) {
      for (const match of source.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
        expect(match[1]).toMatch(/@[0-9a-f]{40}\b/);
      }
    }
  });

  test('every job declares its own time limit', () => {
    // The release conveyor waits for a workflow as long as its heaviest chain of job limits;
    // a job without one would make that GitHub's six-hour default.
    for (const source of [ci, release, retry, load]) {
      const { jobs } = z
        .object({ jobs: z.record(z.string(), z.record(z.string(), z.unknown())) })
        .parse(Bun.YAML.parse(source));
      const unbounded = Object.entries(jobs)
        .filter(([, job]) => typeof job['timeout-minutes'] !== 'number')
        .map(([name]) => name);
      expect(unbounded).toEqual([]);
    }
  });

  test('workflow permissions default to read-only', () => {
    for (const source of [ci, release, retry, load]) {
      expect(source.slice(0, source.indexOf('jobs:'))).toMatch(
        /permissions:\s*\n\s+contents:\s*read/,
      );
    }
  });

  test('the retry repeats only a first failed scheduled or push attempt, and only the retry job may write', () => {
    expect(retry).toContain('workflows: [CI]');
    expect(retry).toContain("github.event.workflow_run.event == 'schedule'");
    expect(retry).toContain("github.event.workflow_run.event == 'push'");
    expect(retry).not.toContain('pull_request');
    expect(retry).toContain("github.event.workflow_run.conclusion == 'failure'");
    expect(retry).toContain('github.event.workflow_run.run_attempt == 1');
    expect(retry.match(/actions:\s*write/g)).toHaveLength(1);
    expect(retry).toContain('bun scripts/ci-retry.ts');
    expect(retry).not.toContain('--dry-run');
    expect(ci).not.toContain('actions: write');
  });

  test('the retry knows the aggregates by the names ci.yml gives them', () => {
    for (const [job, name] of [
      ['artifacts', CI_AGGREGATE_JOB_NAMES[0]],
      ['result', CI_AGGREGATE_JOB_NAMES[1]],
    ] as const) {
      expect(section(job)).toContain(`name: ${name}\n`);
    }
  });
});

describe('target-aware CI graph', () => {
  test('repository contract tests build the public declaration entrypoint first', () => {
    const repository = section('repository', 'portable');
    expect(repository.indexOf('bun --filter stitchkit build')).toBeGreaterThan(
      repository.indexOf('bun run check:scripts'),
    );
    expect(repository.indexOf('bun --filter stitchkit check')).toBeGreaterThan(
      repository.indexOf('bun --filter stitchkit build'),
    );
    expect(
      repository.indexOf("bun scripts/test-suites.ts scripts 'scripts orphans'"),
    ).toBeGreaterThan(repository.indexOf('bun --filter stitchkit check'));
  });

  test('generated starter matrices replace source-template duplication while Agent stays explicit', () => {
    const scaffolder = section('starter-package', 'darwin-native');
    expect(scaffolder).not.toContain('bun run check:template');
    expect(scaffolder).toContain('bun --filter stitchkit-tui build');
    expect(scaffolder).toContain('bun run agent-template-lane');
    expect(scaffolder).toContain('bun run telegram-bot-template-lane');
    expect(scaffolder).toContain('bun run local-service-template-lane');
    expect(scaffolder).toContain('bun run generated-templates-lane');
  });

  test('portable validation starts after planning, never after Darwin', () => {
    expect(section('portable', 'tui')).toContain('needs: plan');
    expect(section('portable', 'tui')).not.toContain('needs: darwin-contained-files');
    expect(section('artifacts', 'result')).toContain('darwin-contained-files');
  });

  test('Darwin qualifies packed filesystem and concurrent command lifetimes', () => {
    const darwin = section('darwin-contained-files', 'supervised');
    expect(darwin).toContain('macos-15');
    expect(darwin).toContain('macos-15-intel');
    expect(darwin).toContain('bun run contained-files-packed-lane');
    expect(darwin).toContain('consumer-lane --native-owners-only --repeat=3');
    expect(darwin).not.toContain('bun run consumer-lane');
  });

  test('Darwin proves and ships the one leaf its native job built', () => {
    const leaf = section('darwin-native', 'darwin-contained-files');
    const lane = section('darwin-contained-files', 'universal-native-build');
    expect(leaf).toContain('node packages/core/scripts/build-contained-files-native.mjs');
    expect(leaf).not.toContain('bun install');
    expect(leaf).toContain('name: darwin-contained-files-');
    expect(leaf).not.toContain('contained-files-packed-lane');
    expect(lane).not.toContain('build:native-contained-files');
    expect(lane).toContain('actions/download-artifact');
    expect(lane.indexOf('actions/download-artifact')).toBeLessThan(
      lane.indexOf('bun --filter stitchkit build'),
    );
  });

  test('starter modes come from the plan and full audits are scheduled', () => {
    const starter = section('starter', 'artifacts');
    expect(ci).toContain("cron: '17 3 * * *'");
    expect(ci).toContain('workflow_dispatch:');
    expect(starter).toContain('fromJSON(needs.plan.outputs.starter-modes)');
    expect(starter).toContain('variant: [blank, repository]');
    expect(starter).toContain('browser: [chromium, webkit]');
  });

  test('the browser and Bun runtime remain immutable and lock-aligned', () => {
    const starter = section('starter', 'artifacts');
    expect(starter).toContain(
      'v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f',
    );
    expect(starter).toContain('BUN_VERSION: 1.4.5');
    expect(starter).toContain('sha512sum --check');
    expect(starter).not.toContain('oven-sh/setup-bun');
  });

  test('one named evidence predicate distinguishes deliberate skips from missing proof', () => {
    expect(section('result')).toContain('bun scripts/ci-evidence.ts result');
    expect(section('artifacts', 'result')).toContain(
      'bun scripts/ci-evidence.ts assembly',
    );
    expect(section('result')).toContain('toJSON(needs)');
    expect(section('result')).toContain('if: always()');
    expect(section('artifacts', 'result')).not.toContain('actions/cache@');
    expect(section('result')).not.toContain('actions/cache@');
    expect(section('darwin-contained-files', 'universal-native-build')).toContain(
      'actions/cache@',
    );
  });

  test('publication downloads one exact-SHA artifact assembled from the train', () => {
    expect(ci.match(/name: release-packages/g)).toHaveLength(1);
    expect(section('artifacts', 'result')).toContain('bun scripts/pack-release-train.ts');
    expect(release).toContain('select-ci-run "$GITHUB_SHA"');
    expect(release).toContain('name: release-packages');
  });

  test('tag reruns rebuild immutable metadata without repeating candidate registry checks', () => {
    expect(release).toContain('release-plan.ts release-metadata "$GITHUB_REF_NAME"');
    expect(release).not.toContain('release-plan.ts preflight "$GITHUB_REF_NAME"');
  });
});
