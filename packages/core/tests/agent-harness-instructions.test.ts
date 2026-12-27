import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  AgentMessageSchema,
  type AgentModelStreamPart,
  type AgentModelSystemMessage,
  type AgentUsage,
  composeAgentPrompt,
  createAgentObservability,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  structuredCompaction,
} from '../src/entrypoints/agent-runtime';
import {
  type AgentHarnessProfileEvent,
  AgentInstructionError,
  createHeadlessAgentHarness,
  loadAgentInstructions,
} from '../src/entrypoints/agent-runtime/harness';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { mountAgentTools } from '../src/entrypoints/tools';

const USAGE: AgentUsage = {
  inputTokens: { value: 5, provenance: 'provider-reported' },
  outputTokens: { value: 3, provenance: 'provider-reported' },
};

const textStep = (text: string): readonly AgentModelStreamPart[] => [
  { type: 'text-start', id: 'txt' },
  { type: 'text-delta', id: 'txt', delta: text },
  { type: 'text-end', id: 'txt' },
  { type: 'finish', finishReason: 'stop', usage: USAGE },
];

const toolStep = (
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
): readonly AgentModelStreamPart[] => [
  { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) },
  { type: 'finish', finishReason: 'tool-calls', usage: USAGE },
];

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const tempDirs: string[] = [];
const restoreModes: string[] = [];

afterEach(async () => {
  for (const target of restoreModes.splice(0)) {
    await chmod(target, 0o644).catch(() => undefined);
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'stitchkit-instructions-'));
  tempDirs.push(dir);
  return dir;
}

async function writeSkill(
  skillsRoot: string,
  name: string,
  description: string,
  body: string,
  extras: Record<string, string> = {},
): Promise<string> {
  const dir = path.join(skillsRoot, name);
  await mkdir(dir, { recursive: true });
  const content = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;
  await writeFile(path.join(dir, 'SKILL.md'), content, 'utf8');
  for (const [rel, text] of Object.entries(extras)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, text, 'utf8');
  }
  return content;
}

describe('loadAgentInstructions', () => {
  test('loads rules and skills, skips absent optional sources and non-skill folders, and tracks revision without body text', async () => {
    const root = await makeTempDir();
    const rulePath = path.join(root, 'AGENTS.md');
    const ruleText = '# Rules\nAlways check types.';
    await writeFile(rulePath, ruleText, 'utf8');

    const skillsRoot = path.join(root, 'skills');
    const skillText = await writeSkill(
      skillsRoot,
      'deploy',
      'Deploy service cleanly.',
      'Step 1: run verification.',
      { 'references/checklist.md': 'Check health endpoint.' },
    );
    await mkdir(path.join(skillsRoot, 'scratch-notes'), { recursive: true });
    await writeFile(path.join(skillsRoot, 'scratch-notes', 'note.txt'), 'not a skill');

    const instructions = await loadAgentInstructions({
      rules: [
        { path: rulePath },
        { path: path.join(root, 'MISSING_OPTIONAL.md'), optional: true },
      ],
      skills: [
        { path: skillsRoot },
        { path: path.join(root, '.agents', 'skills'), optional: true },
      ],
    });

    expect(instructions.rules).toEqual([
      { path: rulePath, sha256: sha256(ruleText), bytes: Buffer.byteLength(ruleText) },
    ]);
    expect(instructions.catalog).toEqual([
      {
        name: 'deploy',
        description: 'Deploy service cleanly.',
        path: path.join(skillsRoot, 'deploy', 'SKILL.md'),
        sha256: sha256(skillText),
        bytes: Buffer.byteLength(skillText),
      },
    ]);
    expect(instructions.skipped).toEqual([path.join(skillsRoot, 'scratch-notes')]);
    expect(instructions.opened()).toEqual([]);
    expect(instructions.revision).toMatch(/^[a-f0-9]{64}$/);
    expect('text' in (instructions.rules[0] ?? {})).toBe(false);
    expect('text' in (instructions.catalog[0] ?? {})).toBe(false);

    const beforeOpen = instructions.systemMessages();
    expect(beforeOpen).toHaveLength(1);
    expect(beforeOpen[0]?.cacheControl).toEqual({ type: 'ephemeral' });
    expect(beforeOpen[0]?.content).toContain('Always check types.');
    expect(beforeOpen[0]?.content).toContain('deploy');
    expect(beforeOpen[0]?.content).toContain('Deploy service cleanly.');
    expect(beforeOpen[0]?.content).not.toContain('Step 1: run verification.');

    // Editing rule file on disk changes revision on next load, not on current snapshot.
    const ruleTextV2 = '# Rules\nAlways check types and lint.';
    await writeFile(rulePath, ruleTextV2, 'utf8');
    expect(instructions.systemMessages()[0]?.content).toContain('Always check types.');
    expect(instructions.systemMessages()[0]?.content).not.toContain('and lint');

    const reloaded = await loadAgentInstructions({
      rules: [{ path: rulePath }],
      skills: [{ path: skillsRoot }],
    });
    expect(reloaded.revision).not.toBe(instructions.revision);
    expect(reloaded.systemMessages()[0]?.content).toContain('and lint.');
  });

  test('readSkill enforces SKILL.md first, keeps snapshot SKILL.md text, reads sub-files fresh from disk, and keeps cache breakpoint between stable and step blocks', async () => {
    const root = await makeTempDir();
    const skillsRoot = path.join(root, 'skills');
    const skillTextV1 = await writeSkill(
      skillsRoot,
      'inspect',
      'Inspect codebase.',
      'Snapshot SKILL body v1.',
      { 'references/guide.md': 'Disk guide v1.' },
    );

    const instructions = await loadAgentInstructions({
      skills: [{ path: skillsRoot }],
    });

    await expect(
      instructions.readSkill({ name: 'inspect', file: 'references/guide.md' }),
    ).rejects.toBeInstanceOf(AgentInstructionError);

    // Edit both SKILL.md and references/guide.md on disk after catalog load.
    await writeFile(
      path.join(skillsRoot, 'inspect', 'SKILL.md'),
      '---\nname: inspect\ndescription: Inspect codebase.\n---\n\nEdited SKILL body v2.',
      'utf8',
    );
    const guideV2 = 'Disk guide v2 after catalog load.';
    await writeFile(
      path.join(skillsRoot, 'inspect', 'references', 'guide.md'),
      guideV2,
      'utf8',
    );

    const receipt = await instructions.readSkill({ name: 'inspect' });
    expect(receipt).toEqual({
      skill: 'inspect',
      file: 'SKILL.md',
      path: path.join(skillsRoot, 'inspect', 'SKILL.md'),
      sha256: sha256(skillTextV1),
      bytes: Buffer.byteLength(skillTextV1),
      revision: instructions.revision,
      files: ['SKILL.md', 'references/guide.md'],
    });
    expect('text' in receipt).toBe(false);

    const subReceipt = await instructions.readSkill({
      name: 'inspect',
      file: 'references/guide.md',
    });
    expect(subReceipt.sha256).toBe(sha256(guideV2));
    expect(subReceipt.bytes).toBe(Buffer.byteLength(guideV2));
    expect(instructions.opened()).toHaveLength(2);

    const messages = instructions.systemMessages({
      preamble: 'App preamble',
      stepSuffix: 'App step note',
    });
    expect(messages).toHaveLength(2);
    expect(messages[0]?.cacheControl).toEqual({ type: 'ephemeral' });
    expect(messages[0]?.content).toContain('App preamble');
    expect(messages[0]?.content).not.toContain('Snapshot SKILL body v1.');
    expect(messages[1]?.cacheControl).toBeUndefined();
    expect(messages[1]?.content).toContain('Snapshot SKILL body v1.');
    expect(messages[1]?.content).not.toContain('Edited SKILL body v2.');
    expect(messages[1]?.content).toContain(guideV2);
    expect(messages[1]?.content).toContain('App step note');
  });

  test('allows symlinks staying inside the skill folder and refuses escaping symlinks, .., and hidden files', async () => {
    const root = await makeTempDir();
    const skillsRoot = path.join(root, 'skills');
    const outsideFile = path.join(root, 'secret.txt');
    await writeFile(outsideFile, 'TOP SECRET', 'utf8');

    await writeSkill(skillsRoot, 'safe-link', 'Safe internal symlink.', 'Read alias.', {
      'references/real.md': 'Internal reference body.',
    });
    await symlink(
      path.join(skillsRoot, 'safe-link', 'references', 'real.md'),
      path.join(skillsRoot, 'safe-link', 'references', 'alias.md'),
    );
    await writeFile(
      path.join(skillsRoot, 'safe-link', '.hidden.md'),
      'Hidden secret',
      'utf8',
    );

    const safeInstructions = await loadAgentInstructions({
      skills: [{ path: skillsRoot }],
    });
    const safeReceipt = await safeInstructions.readSkill({ name: 'safe-link' });
    expect(safeReceipt.files).toEqual([
      'SKILL.md',
      'references/alias.md',
      'references/real.md',
    ]);
    const aliasReceipt = await safeInstructions.readSkill({
      name: 'safe-link',
      file: 'references/alias.md',
    });
    expect(aliasReceipt.bytes).toBe(Buffer.byteLength('Internal reference body.'));

    await expect(
      safeInstructions.readSkill({ name: 'safe-link', file: '../secret.txt' }),
    ).rejects.toThrow(AgentInstructionError);
    await expect(
      safeInstructions.readSkill({ name: 'safe-link', file: '.hidden.md' }),
    ).rejects.toThrow(AgentInstructionError);

    // Escaping symlink inside a skill folder must refuse loudly (naming the file), never skip silently.
    await writeSkill(skillsRoot, 'escape-link', 'Escaping symlink.', 'Body.');
    await symlink(
      outsideFile,
      path.join(skillsRoot, 'escape-link', 'references-escape.md'),
    );

    const escapeInstructions = await loadAgentInstructions({
      skills: [{ path: skillsRoot }],
    });
    let caught: unknown;
    try {
      await escapeInstructions.readSkill({ name: 'escape-link' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentInstructionError);
    if (caught instanceof AgentInstructionError) {
      expect(caught.code).toBe('OUTSIDE_ROOT');
      expect(caught.path).toContain('references-escape.md');
    }
  });

  test('refuses missing required rules, empty/binary/oversized/unreadable optional rules, and duplicate skill names', async () => {
    const root = await makeTempDir();
    const missingRule = path.join(root, 'MISSING.md');
    let caught: unknown;
    try {
      await loadAgentInstructions({ rules: [{ path: missingRule }] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentInstructionError);
    if (caught instanceof AgentInstructionError) {
      expect(caught.code).toBe('NOT_FOUND');
      expect(caught.path).toBe(missingRule);
    }

    // optional: true softens absence ONLY, never empty/binary/oversized/unreadable.
    const emptyPath = path.join(root, 'empty.md');
    await writeFile(emptyPath, '   \n\t  ', 'utf8');
    await expect(
      loadAgentInstructions({ rules: [{ path: emptyPath, optional: true }] }),
    ).rejects.toThrow(AgentInstructionError);

    const binaryPath = path.join(root, 'binary.md');
    await writeFile(binaryPath, 'abc\0def', 'utf8');
    await expect(
      loadAgentInstructions({ rules: [{ path: binaryPath, optional: true }] }),
    ).rejects.toThrow(AgentInstructionError);

    const hugePath = path.join(root, 'huge.md');
    await writeFile(hugePath, 'x'.repeat(200), 'utf8');
    await expect(
      loadAgentInstructions({
        rules: [{ path: hugePath, optional: true }],
        limits: { maxFileBytes: 100 },
      }),
    ).rejects.toThrow(AgentInstructionError);

    if (process.getuid?.() !== 0) {
      const unreadablePath = path.join(root, 'unreadable.md');
      await writeFile(unreadablePath, 'cannot read', 'utf8');
      await chmod(unreadablePath, 0o000);
      restoreModes.push(unreadablePath);
      await expect(
        loadAgentInstructions({ rules: [{ path: unreadablePath, optional: true }] }),
      ).rejects.toThrow(AgentInstructionError);
    }

    // Duplicate skill name across two directories is refused.
    const dirA = path.join(root, 'skills-a');
    const dirB = path.join(root, 'skills-b');
    await writeSkill(dirA, 'shared', 'First copy.', 'Body A.');
    await writeSkill(dirB, 'shared', 'Second copy.', 'Body B.');
    await expect(
      loadAgentInstructions({ skills: [{ path: dirA }, { path: dirB }] }),
    ).rejects.toThrow(AgentInstructionError);

    // Enforces maxTotalBytes, maxSkills, maxSkillFiles, maxDepth, and cacheControl: false.
    const twoSkillsDir = path.join(root, 'skills-two');
    await writeSkill(twoSkillsDir, 's1', 'First.', 'Body one.', {
      'a/b/deep.md': 'Deep file.',
      'extra.md': 'Extra file.',
    });
    await writeSkill(twoSkillsDir, 's2', 'Second.', 'Body two.');
    await expect(
      loadAgentInstructions({
        skills: [{ path: twoSkillsDir }],
        limits: { maxSkills: 1 },
      }),
    ).rejects.toThrow(AgentInstructionError);
    await expect(
      loadAgentInstructions({
        skills: [{ path: twoSkillsDir }],
        limits: { maxTotalBytes: 20 },
      }),
    ).rejects.toThrow(AgentInstructionError);
    const boundedFiles = await loadAgentInstructions({
      skills: [{ path: twoSkillsDir }],
      limits: { maxSkillFiles: 2 },
    });
    await expect(boundedFiles.readSkill({ name: 's1' })).rejects.toThrow(
      AgentInstructionError,
    );
    const boundedDepth = await loadAgentInstructions({
      skills: [{ path: twoSkillsDir }],
      limits: { maxDepth: 1 },
    });
    await expect(boundedDepth.readSkill({ name: 's1' })).rejects.toThrow(
      AgentInstructionError,
    );
    expect(
      boundedDepth.systemMessages({ cacheControl: false })[0]?.cacheControl,
    ).toBeUndefined();
  });

  test('restore(messages) reopens skills in current on-disk version and reports vanished skills in missing', async () => {
    const root = await makeTempDir();
    const skillsRoot = path.join(root, 'skills');
    await writeSkill(skillsRoot, 'alpha', 'Alpha skill.', 'Alpha body v2.');

    const instructions = await loadAgentInstructions({ skills: [{ path: skillsRoot }] });
    const restored = await instructions.restore([
      {
        schemaVersion: 1,
        id: 'm1',
        conversationId: 'c1',
        role: 'assistant',
        status: 'committed',
        parts: [
          {
            type: 'tool-call',
            callId: 'call-1',
            toolName: 'read_skill',
            input: { name: 'alpha' },
          },
          {
            type: 'tool-result',
            callId: 'call-1',
            toolName: 'read_skill',
            outcome: 'success',
            output: { type: 'json', value: { skill: 'alpha', file: 'SKILL.md' } },
          },
          {
            type: 'tool-call',
            callId: 'call-2',
            toolName: 'read_skill',
            input: { name: 'vanished' },
          },
          {
            type: 'tool-result',
            callId: 'call-2',
            toolName: 'read_skill',
            outcome: 'success',
            output: { type: 'json', value: { skill: 'vanished', file: 'SKILL.md' } },
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]);

    expect(restored.restored.map(({ skill, file }) => `${skill}:${file}`)).toEqual([
      'alpha:SKILL.md',
    ]);
    expect(restored.missing).toEqual([{ skill: 'vanished', file: 'SKILL.md' }]);
    expect(instructions.systemMessages()[1]?.content).toContain('Alpha body v2.');
  });

  test('parses block scalars (>-, |-, >+, |2-), multi-line plain scalars, and next-line values, and refuses malformed frontmatter', async () => {
    const cases: readonly { head: string; expected: string }[] = [
      {
        head: 'description: >-\n  Folded text\n  goes on',
        expected: 'Folded text goes on',
      },
      { head: 'description: |-\n  Line one\n  Line two', expected: 'Line one\nLine two' },
      { head: 'description: >+\n  Folded\n  text', expected: 'Folded text\n' },
      { head: 'description: >+\n  Folded\n  text\n', expected: 'Folded text\n\n' },
      {
        head: 'description: |2-\n    Indented\n    lines',
        expected: '  Indented\n  lines',
      },
      { head: 'description: Plain text\n  goes on', expected: 'Plain text goes on' },
      { head: 'description:\n  Next line goes on', expected: 'Next line goes on' },
      // The items of a list may stand under their key without indentation.
      {
        head: 'allowed-tools:\n- Read\n- Bash\ndescription: After a list',
        expected: 'After a list',
      },
    ];
    for (const item of cases) {
      const root = await makeTempDir();
      const skillsRoot = path.join(root, 'skills');
      await mkdir(path.join(skillsRoot, 'sample'), { recursive: true });
      await writeFile(
        path.join(skillsRoot, 'sample', 'SKILL.md'),
        `---\nname: sample\n${item.head}\n---\n\nBody.`,
        'utf8',
      );
      const loaded = await loadAgentInstructions({ skills: [{ path: skillsRoot }] });
      expect(loaded.catalog[0]?.description).toBe(item.expected);
    }

    const malformed = [
      'description: "unclosed quote',
      "description: 'unclosed single",
      'description: >--\n  bad chomp',
      'description:\n  - list item',
      'description:\n- list item',
      'description: text\n- list item',
      'description: "ok" trailing',
    ];
    for (const bad of malformed) {
      const root = await makeTempDir();
      const skillsRoot = path.join(root, 'skills');
      await mkdir(path.join(skillsRoot, 'broken'), { recursive: true });
      await writeFile(
        path.join(skillsRoot, 'broken', 'SKILL.md'),
        `---\nname: broken\n${bad}\n---\n\nBody.`,
        'utf8',
      );
      await expect(
        loadAgentInstructions({ skills: [{ path: skillsRoot }] }),
      ).rejects.toThrow(AgentInstructionError);
    }
  });
});

describe('createHeadlessAgentHarness with instructions', () => {
  test('delivers updated rules across runs, installs read_skill body on next step, and preserves opened skills across compaction into the next run', async () => {
    const root = await makeTempDir();
    const rulePath = path.join(root, 'AGENTS.md');
    const skillsRoot = path.join(root, 'skills');
    await writeFile(rulePath, 'Rule version ONE.', 'utf8');
    await writeSkill(skillsRoot, 'deploy', 'Deploy workflow.', 'Deploy body V1.');

    const seenInstructions: (readonly AgentModelSystemMessage[])[] = [];
    const scripted = createScriptedModelDriver({
      steps: [
        // Run 1, step 0: open deploy skill.
        toolStep('read-1', 'read_skill', { name: 'deploy' }),
        // Run 1, step 1: finish after receiving deploy body.
        textStep('deployed-1'),
        // Run 2, step 0 (after compaction removed Run 1!): should still see deploy body V2 + rule V2.
        textStep('deployed-2'),
        // Run 3, step 0 (after deploy was deleted from disk): continues and reports missing in profile.
        textStep('deployed-3'),
      ],
    });
    const driver = {
      provider: scripted.provider,
      modelId: scripted.modelId,
      stream(
        request: Parameters<typeof scripted.stream>[0],
        signal: Parameters<typeof scripted.stream>[1],
      ) {
        seenInstructions.push(request.instructions);
        return scripted.stream(request, signal);
      },
    };

    const compact = structuredCompaction({
      schema: z.object({ summary: z.string() }),
      keepRecentTurns: 0,
      threshold: () => true,
      summarize: () => ({ summary: 'Compacted prior turn.' }),
      createSummaryMessage: ({ conversationId, summary }) => {
        const now = new Date().toISOString();
        return AgentMessageSchema.parse({
          schemaVersion: 1,
          id: 'summary-after-run-1',
          conversationId,
          role: 'summary',
          status: 'committed',
          parts: [{ type: 'text', text: summary.summary }],
          createdAt: now,
          updatedAt: now,
        });
      },
    });
    const store = createMemoryAgentRuntimeStore();
    const profiles: AgentHarnessProfileEvent[] = [];
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'scripted',
            modelId: 'scripted-1',
            contextWindow: 32_000,
            capabilities: ['tools'],
          },
          driver,
        }),
      },
      instructions: {
        load: () =>
          loadAgentInstructions({
            rules: [{ path: rulePath }],
            skills: [{ path: skillsRoot, optional: true }],
          }),
        preamble: () => 'Harness intro.',
        stepInstructions: ({ instructions }) =>
          instructions.opened().length === 0
            ? 'Open a matching skill first.'
            : 'Follow opened skills.',
      },
      promptBudget: ({ contextWindow }) => ({
        contextWindow,
        reservedOutput: 512,
        toolSchemas: { value: 100, provenance: 'measured' },
        attachments: { value: 0, provenance: 'measured' },
        providerOverhead: { provenance: 'unavailable' },
      }),
      tools: (context) =>
        mountAgentTools({
          runtimeTools: [...context.instructions.runtimeTools],
          access: { gate: context.toolFenceLifecycle },
        }),
      onProfile: (event) => {
        profiles.push(event);
      },
    });

    try {
      // Run 1: opens deploy skill.
      const run1 = await harness.submit({
        conversationId: 'conv-compact',
        idempotencyKey: 'turn-1',
        context: {},
        parts: [{ type: 'text', text: 'deploy now' }],
        metadata: {},
      }).result;
      expect(run1.reason).toBe('success');
      expect(seenInstructions).toHaveLength(2);
      // Step 0: stable block has rules + catalog + cacheControl; step block has no skill body yet.
      expect(seenInstructions[0]?.[0]?.cacheControl).toEqual({ type: 'ephemeral' });
      expect(seenInstructions[0]?.[0]?.content).toContain('Rule version ONE.');
      expect(seenInstructions[0]?.[0]?.content).not.toContain('Deploy body V1.');
      expect(seenInstructions[0]?.[1]?.content).toContain('Open a matching skill first.');
      // Step 1: stable block byte-identical; step block now carries Deploy body V1.
      expect(seenInstructions[1]?.[0]?.content).toBe(seenInstructions[0]?.[0]?.content);
      expect(seenInstructions[1]?.[1]?.content).toContain('Deploy body V1.');
      expect(seenInstructions[1]?.[1]?.content).toContain('Follow opened skills.');

      // Compact Run 1 away in the store BEFORE Run 2 starts, proving read_skill is gone from messages.
      const compacted = await compact({
        conversationId: 'conv-compact',
        store,
        signal: new AbortController().signal,
      });
      expect(compacted.outcome).toBe('applied');
      const snapshotBeforeRun2 = await store.loadSnapshot('conv-compact');
      expect(
        snapshotBeforeRun2.messages.some((m) =>
          m.parts.some((p) => p.type === 'tool-call' && p.toolName === 'read_skill'),
        ),
      ).toBe(false);

      // Update both rule and skill on disk before Run 2.
      await writeFile(rulePath, 'Rule version TWO.', 'utf8');
      await writeSkill(skillsRoot, 'deploy', 'Deploy workflow.', 'Deploy body V2.');

      // Run 2: starts with compacted history (no read_skill in messages) and MUST still see deploy V2!
      const run2 = await harness.submit({
        conversationId: 'conv-compact',
        idempotencyKey: 'turn-2',
        context: {},
        parts: [{ type: 'text', text: 'deploy again' }],
        metadata: {},
      }).result;
      expect(run2.reason).toBe('success');
      expect(seenInstructions[2]?.[0]?.content).toContain('Rule version TWO.');
      expect(seenInstructions[2]?.[0]?.content).not.toContain('Rule version ONE.');
      expect(seenInstructions[2]?.[1]?.content).toContain('Deploy body V2.');

      // Delete deploy skill from disk before Run 3; Run 3 succeeds and reports missing in profile.
      await rm(path.join(skillsRoot, 'deploy'), { recursive: true, force: true });
      const run3 = await harness.submit({
        conversationId: 'conv-compact',
        idempotencyKey: 'turn-3',
        context: {},
        parts: [{ type: 'text', text: 'check status' }],
        metadata: {},
      }).result;
      expect(run3.reason).toBe('success');
      expect(profiles[2]?.instructions.missing).toEqual([
        { skill: 'deploy', file: 'SKILL.md' },
      ]);
    } finally {
      await harness.close();
    }
  });

  test('fails before any model call when load() rejects, clears per-run entry, and isolates two concurrent conversations', async () => {
    const root = await makeTempDir();
    const ruleA = path.join(root, 'RULE_A.md');
    const ruleB = path.join(root, 'RULE_B.md');
    const missingRule = path.join(root, 'MISSING.md');
    await writeFile(ruleA, 'RULE_CONTENT_ALPHA', 'utf8');
    await writeFile(ruleB, 'RULE_CONTENT_BETA', 'utf8');

    const seenByCall: string[] = [];
    let streamCalls = 0;
    const driver = {
      provider: 'scripted',
      modelId: 'scripted-1',
      async stream(request: {
        readonly instructions: readonly AgentModelSystemMessage[];
      }) {
        streamCalls += 1;
        seenByCall.push(request.instructions.map((m) => m.content).join('\n'));
        return {
          parts: {
            async *[Symbol.asyncIterator]() {
              for (const part of textStep(`ok-${streamCalls}`)) yield part;
            },
          },
        };
      },
    };

    const observedCauses: string[] = [];
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({ rulePath: z.string() }),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: createMemoryAgentRuntimeStore(),
      observe: createAgentObservability({
        includeInternalCause: true,
        write: (event) => {
          if ('internalCause' in event && event.internalCause !== undefined) {
            observedCauses.push(
              event.internalCause instanceof Error
                ? event.internalCause.message
                : String(event.internalCause),
            );
          }
        },
      }),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'scripted',
            modelId: 'scripted-1',
            contextWindow: 16_000,
            capabilities: [],
          },
          driver,
        }),
      },
      instructions: {
        load: ({ context }) =>
          loadAgentInstructions({ rules: [{ path: context.rulePath }] }),
      },
      promptBudget: ({ contextWindow }) => ({
        contextWindow,
        reservedOutput: 512,
        toolSchemas: { value: 0, provenance: 'measured' },
        attachments: { value: 0, provenance: 'measured' },
        providerOverhead: { provenance: 'unavailable' },
      }),
      tools: () => ({}),
    });

    try {
      // Failing load must NOT invoke the model at all, and reports the missing file cause.
      const failed = await harness.submit({
        conversationId: 'conv-fail',
        idempotencyKey: 'fail-1',
        context: { rulePath: missingRule },
        parts: [{ type: 'text', text: 'hi' }],
        metadata: {},
      }).result;
      expect(failed.reason).toBe('runtime_failure');
      expect(streamCalls).toBe(0);
      expect(observedCauses.some((cause) => cause.includes(missingRule))).toBe(true);

      // Two concurrent conversations stay isolated and succeed cleanly after the prior failure.
      const [resA, resB] = await Promise.all([
        harness.submit({
          conversationId: 'conv-a',
          idempotencyKey: 'a-1',
          context: { rulePath: ruleA },
          parts: [{ type: 'text', text: 'hello a' }],
          metadata: {},
        }).result,
        harness.submit({
          conversationId: 'conv-b',
          idempotencyKey: 'b-1',
          context: { rulePath: ruleB },
          parts: [{ type: 'text', text: 'hello b' }],
          metadata: {},
        }).result,
      ]);

      expect(resA.reason).toBe('success');
      expect(resB.reason).toBe('success');
      expect(streamCalls).toBe(2);
      expect(seenByCall.some((text) => text.includes('RULE_CONTENT_ALPHA'))).toBe(true);
      expect(seenByCall.some((text) => text.includes('RULE_CONTENT_BETA'))).toBe(true);
      expect(
        seenByCall.every(
          (text) =>
            !(text.includes('RULE_CONTENT_ALPHA') && text.includes('RULE_CONTENT_BETA')),
        ),
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  test('preserves protocol.acceptTerminal continuation instructions and calls stepInstructions once for step 0', async () => {
    const root = await makeTempDir();
    const skillsRoot = path.join(root, 'skills');
    await writeSkill(skillsRoot, 'deploy', 'Deploy workflow.', 'Deploy body.');

    const seenInstructions: (readonly AgentModelSystemMessage[])[] = [];
    const seenStepNumbers: number[] = [];
    let acceptCalls = 0;
    const scripted = createScriptedModelDriver({
      steps: [
        // Step 0: text only -> acceptTerminal returns continuation instructions!
        textStep('draft-1'),
        // Step 1: receives CONTINUE-WORDS, opens deploy skill!
        toolStep('read-1', 'read_skill', { name: 'deploy' }),
        // Step 2: back to normal harness instructions with deploy body!
        textStep('final-answer'),
      ],
    });
    const driver = {
      provider: scripted.provider,
      modelId: scripted.modelId,
      stream(
        request: Parameters<typeof scripted.stream>[0],
        signal: Parameters<typeof scripted.stream>[1],
      ) {
        seenInstructions.push(request.instructions);
        return scripted.stream(request, signal);
      },
    };

    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: () =>
          acceptCalls++ === 0
            ? {
                action: 'continue',
                message: { role: 'user', content: 'keep going' },
                instructions: 'CONTINUE-WORDS',
              }
            : true,
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'scripted',
            modelId: 'scripted-1',
            contextWindow: 32_000,
            capabilities: ['tools'],
          },
          driver,
        }),
      },
      instructions: {
        load: () => loadAgentInstructions({ skills: [{ path: skillsRoot }] }),
        stepInstructions: ({ stepNumber }) => {
          seenStepNumbers.push(stepNumber);
          return `STEP-NOTE-${stepNumber}`;
        },
      },
      promptBudget: ({ contextWindow }) => ({
        contextWindow,
        reservedOutput: 512,
        toolSchemas: { value: 100, provenance: 'measured' },
        attachments: { value: 0, provenance: 'measured' },
        providerOverhead: { provenance: 'unavailable' },
      }),
      tools: (context) =>
        mountAgentTools({
          runtimeTools: [...context.instructions.runtimeTools],
          access: { gate: context.toolFenceLifecycle },
        }),
    });

    try {
      const result = await harness.submit({
        conversationId: 'conv-continue',
        idempotencyKey: 'turn-1',
        context: {},
        parts: [{ type: 'text', text: 'start' }],
        metadata: {},
      }).result;
      expect(result.reason).toBe('success');
      expect(seenInstructions).toHaveLength(3);
      // Step 0 called stepInstructions once (never twice).
      expect(seenStepNumbers).toEqual([0, 2]);
      // Step 1 received continuation instructions untouched.
      expect(seenInstructions[1]?.map((m) => m.content).join('\n')).toContain(
        'CONTINUE-WORDS',
      );
      // Step 2 resumed harness instructions with newly opened deploy body.
      expect(seenInstructions[2]?.[1]?.content).toContain('Deploy body.');
      expect(seenInstructions[2]?.[1]?.content).toContain('STEP-NOTE-2');
    } finally {
      await harness.close();
    }
  });

  test('skips event-log reads without instructions or before compaction, and preserves missing skills even when another skill opens until the missing file returns', async () => {
    const root = await makeTempDir();
    const skillsRoot = path.join(root, 'skills');
    await writeSkill(skillsRoot, 'alpha', 'Alpha skill.', 'Alpha body.');
    await writeSkill(skillsRoot, 'beta', 'Beta skill.', 'Beta body.');

    // 1) Harness without instructions adds zero readEvents and zero loadSnapshot calls beyond bare createAgentRuntime.
    const measureStore = () => {
      const inner = createMemoryAgentRuntimeStore();
      const counts = { readEvents: 0, loadSnapshot: 0 };
      const origRead = inner.readEvents.bind(inner);
      const origSnap = inner.loadSnapshot.bind(inner);
      const proxy: typeof inner = {
        ...inner,
        readEvents: (input) => {
          counts.readEvents += 1;
          return origRead(input);
        },
        loadSnapshot: (id) => {
          counts.loadSnapshot += 1;
          return origSnap(id);
        },
      };
      return { store: proxy, counts };
    };
    const baseline = measureStore();
    const rawRuntime = createAgentRuntime({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: baseline.store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'scripted',
            modelId: 'scripted-1',
            contextWindow: 16_000,
            capabilities: [],
          },
          driver: createScriptedModelDriver({ steps: [textStep('raw-ok')] }),
        }),
      },
      prompt: composeAgentPrompt([]),
      tools: () => ({}),
    });
    try {
      const rawRes = await rawRuntime.submit({
        conversationId: 'conv-raw',
        idempotencyKey: 'raw-1',
        context: {},
        parts: [{ type: 'text', text: 'hi' }],
        metadata: {},
      }).result;
      expect(rawRes.reason).toBe('success');
    } finally {
      await rawRuntime.close();
    }

    const bare = measureStore();
    const bareHarness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: bare.store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'scripted',
            modelId: 'scripted-1',
            contextWindow: 16_000,
            capabilities: [],
          },
          driver: createScriptedModelDriver({ steps: [textStep('bare-ok')] }),
        }),
      },
      promptBudget: ({ contextWindow }) => ({
        contextWindow,
        reservedOutput: 512,
        toolSchemas: { value: 0, provenance: 'measured' },
        attachments: { value: 0, provenance: 'measured' },
        providerOverhead: { provenance: 'unavailable' },
      }),
      tools: () => ({}),
    });
    try {
      const bareRes = await bareHarness.submit({
        conversationId: 'conv-bare',
        idempotencyKey: 'b1',
        context: {},
        parts: [{ type: 'text', text: 'hi' }],
        metadata: {},
      }).result;
      expect(bareRes.reason).toBe('success');
      expect(bare.counts.readEvents).toBe(baseline.counts.readEvents);
      expect(bare.counts.loadSnapshot).toBe(baseline.counts.loadSnapshot);
    } finally {
      await bareHarness.close();
    }

    // 2) Harness with instructions skips readEvents before compaction, reads after compaction,
    // keeps missing skills recorded when another skill opens, and reopens them when restored on disk.
    const store = createMemoryAgentRuntimeStore();
    let eventReads = 0;
    const origReadEvents = store.readEvents.bind(store);
    const countedStore: typeof store = {
      ...store,
      readEvents: (input) => {
        eventReads += 1;
        return origReadEvents(input);
      },
    };
    const seenInstructions: (readonly AgentModelSystemMessage[])[] = [];
    const profiles: AgentHarnessProfileEvent[] = [];
    const scripted = createScriptedModelDriver({
      steps: [
        // Run 1: opens alpha.
        toolStep('r-alpha', 'read_skill', { name: 'alpha' }),
        textStep('r1-done'),
        // Run 2 (after compaction & deleting alpha): opens beta.
        toolStep('r-beta', 'read_skill', { name: 'beta' }),
        textStep('r2-done'),
        // Run 3 (alpha still missing): alpha must still be reported missing, beta still open.
        textStep('r3-done'),
        // Run 4 (alpha recreated on disk): both alpha and beta must be open, missing empty!
        textStep('r4-done'),
      ],
    });
    const driver = {
      provider: scripted.provider,
      modelId: scripted.modelId,
      stream(
        request: Parameters<typeof scripted.stream>[0],
        signal: Parameters<typeof scripted.stream>[1],
      ) {
        seenInstructions.push(request.instructions);
        return scripted.stream(request, signal);
      },
    };
    const compact = structuredCompaction({
      schema: z.object({ summary: z.string() }),
      keepRecentTurns: 0,
      threshold: () => true,
      summarize: () => ({ summary: 'Compacted.' }),
      createSummaryMessage: ({ conversationId, summary }) => {
        const now = new Date().toISOString();
        return AgentMessageSchema.parse({
          schemaVersion: 1,
          id: 'summary-missing-test',
          conversationId,
          role: 'summary',
          status: 'committed',
          parts: [{ type: 'text', text: summary.summary }],
          createdAt: now,
          updatedAt: now,
        });
      },
    });
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: countedStore,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'scripted',
            modelId: 'scripted-1',
            contextWindow: 32_000,
            capabilities: ['tools'],
          },
          driver,
        }),
      },
      instructions: {
        load: () => loadAgentInstructions({ skills: [{ path: skillsRoot }] }),
      },
      promptBudget: ({ contextWindow }) => ({
        contextWindow,
        reservedOutput: 512,
        toolSchemas: { value: 100, provenance: 'measured' },
        attachments: { value: 0, provenance: 'measured' },
        providerOverhead: { provenance: 'unavailable' },
      }),
      tools: (context) =>
        mountAgentTools({
          runtimeTools: [...context.instructions.runtimeTools],
          access: { gate: context.toolFenceLifecycle },
        }),
      onProfile: (event) => {
        profiles.push(event);
      },
    });
    try {
      // Run 1: no summary yet -> same readEvents baseline as bare runtime (zero slot scans).
      const r1 = await harness.submit({
        conversationId: 'conv-missing',
        idempotencyKey: 'm1',
        context: {},
        parts: [{ type: 'text', text: 'open alpha' }],
        metadata: {},
      }).result;
      expect(r1.reason).toBe('success');
      expect(eventReads).toBe(baseline.counts.readEvents);

      // Compact Run 1 away and delete alpha from disk.
      const compacted = await compact({
        conversationId: 'conv-missing',
        store,
        signal: new AbortController().signal,
      });
      expect(compacted.outcome).toBe('applied');
      await rm(path.join(skillsRoot, 'alpha'), { recursive: true, force: true });

      // Run 2: has summary -> reads state slot (extra readEvents above runtime baseline), reports alpha missing, opens beta.
      const beforeRun2Reads = eventReads;
      const r2 = await harness.submit({
        conversationId: 'conv-missing',
        idempotencyKey: 'm2',
        context: {},
        parts: [{ type: 'text', text: 'open beta' }],
        metadata: {},
      }).result;
      expect(r2.reason).toBe('success');
      expect(eventReads - beforeRun2Reads).toBeGreaterThan(baseline.counts.readEvents);
      expect(profiles[1]?.instructions.missing).toEqual([
        { skill: 'alpha', file: 'SKILL.md' },
      ]);

      // Run 3: alpha is still missing even though beta was opened in Run 2!
      const r3 = await harness.submit({
        conversationId: 'conv-missing',
        idempotencyKey: 'm3',
        context: {},
        parts: [{ type: 'text', text: 'check missing' }],
        metadata: {},
      }).result;
      expect(r3.reason).toBe('success');
      expect(profiles[2]?.instructions.missing).toEqual([
        { skill: 'alpha', file: 'SKILL.md' },
      ]);
      expect(seenInstructions[4]?.[1]?.content).toContain('Beta body.');

      // Recreate alpha on disk -> Run 4 automatically reopens alpha and beta!
      await writeSkill(skillsRoot, 'alpha', 'Alpha skill.', 'Alpha returned.');
      const r4 = await harness.submit({
        conversationId: 'conv-missing',
        idempotencyKey: 'm4',
        context: {},
        parts: [{ type: 'text', text: 'alpha back' }],
        metadata: {},
      }).result;
      expect(r4.reason).toBe('success');
      expect(profiles[3]?.instructions.missing).toEqual([]);
      expect(seenInstructions[5]?.[1]?.content).toContain('Alpha returned.');
      expect(seenInstructions[5]?.[1]?.content).toContain('Beta body.');
    } finally {
      await harness.close();
    }
  });
});
