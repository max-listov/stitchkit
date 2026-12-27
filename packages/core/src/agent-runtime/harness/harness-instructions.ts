import { z } from 'zod';
import type { AgentCacheControl, AgentModelSystemMessage } from '../../agent-parts/model';
import { defineRuntimeTool } from '../../tools/runtime-tool';
import type { AgentCodingToolDefinition } from '../coding/coding-tool-contract';
import type { AgentMessage } from '../schemas';
import {
  AgentInstructionError,
  type AgentInstructionLimits,
  AgentInstructionLimitsSchema,
  type AgentInstructionSource,
  AgentInstructionSourceSchema,
  DEFAULT_INSTRUCTION_LIMITS,
  sha256Hex,
} from './harness-instructions-io';
import {
  type DiscoveredSkill,
  listSkillFiles,
  loadRuleFiles,
  loadSkillCatalog,
  normalizeSkillRelativePath,
  readSkillRelativeFile,
} from './harness-instructions-skills';

/** Metadata for one loaded rule file, without its text body. */
export const AgentInstructionFileSchema = z
  .object({
    path: z.string().min(1),
    sha256: z.string().min(1),
    bytes: z.int().nonnegative(),
  })
  .strict();

/** Metadata for one loaded rule file. */
export type AgentInstructionFile = z.infer<typeof AgentInstructionFileSchema>;

/** Catalog entry shown to the model for one discovered skill, without its body. */
export const AgentSkillCatalogEntrySchema = z
  .object({
    name: z.string().min(1),
    description: z.string().min(1),
    path: z.string().min(1),
    sha256: z.string().min(1),
    bytes: z.int().nonnegative(),
  })
  .strict();

/** Catalog entry for one discovered skill. */
export type AgentSkillCatalogEntry = z.infer<typeof AgentSkillCatalogEntrySchema>;

/** Metadata for one skill file currently opened in a run snapshot, without its text body. */
export const AgentOpenedSkillFileSchema = z
  .object({
    skill: z.string().min(1),
    file: z.string().min(1),
    path: z.string().min(1),
    sha256: z.string().min(1),
    bytes: z.int().nonnegative(),
  })
  .strict();

/** Metadata for one opened skill file. */
export type AgentOpenedSkillFile = z.infer<typeof AgentOpenedSkillFileSchema>;

/** Receipt returned by `read_skill` (metadata and file listing only, never body text). */
export const AgentReadSkillReceiptSchema = z
  .object({
    skill: z.string().min(1),
    file: z.string().min(1),
    path: z.string().min(1),
    sha256: z.string().min(1),
    bytes: z.int().nonnegative(),
    revision: z.string().min(1),
    files: z.array(z.string().min(1)),
  })
  .strict();

/** Receipt returned by `readSkill` and the `read_skill` runtime tool. */
export type AgentReadSkillReceipt = z.infer<typeof AgentReadSkillReceiptSchema>;

/** Reference to a previously opened skill file that is no longer present on disk. */
export const AgentInstructionMissingSkillSchema = z
  .object({
    skill: z.string().min(1),
    file: z.string().min(1),
  })
  .strict();

/** Reference to a missing skill file reported by `restore`. */
export type AgentInstructionMissingSkill = z.infer<
  typeof AgentInstructionMissingSkillSchema
>;

/** Result of restoring previously opened skills on a fresh instruction snapshot. */
export interface AgentInstructionRestoreResult {
  readonly restored: readonly AgentOpenedSkillFile[];
  readonly missing: readonly AgentInstructionMissingSkill[];
}

/** Configuration accepted by `loadAgentInstructions`. */
export interface AgentInstructionsConfig {
  readonly rules?: readonly AgentInstructionSource[];
  readonly skills?: readonly AgentInstructionSource[];
  readonly limits?: Partial<AgentInstructionLimits>;
}

/** Options accepted by `AgentInstructionSnapshot.systemMessages`. */
export interface AgentInstructionSystemMessagesOptions {
  /** App-owned stable framing prepended ahead of loaded rules and the skill catalog. */
  readonly preamble?: string;
  /** App-owned per-step text appended after opened skill bodies. */
  readonly stepSuffix?: string;
  /** Cache breakpoint applied to the stable block (`{ type: 'ephemeral' }` by default; `false` disables). */
  readonly cacheControl?: AgentCacheControl | false;
}

/** One run's immutable rules/catalog snapshot plus its in-run opened skills and `read_skill` tool. */
export interface AgentInstructionSnapshot {
  readonly revision: string;
  readonly rules: readonly AgentInstructionFile[];
  readonly catalog: readonly AgentSkillCatalogEntry[];
  readonly skipped: readonly string[];
  /** Metadata of every skill file opened in this snapshot, without body text. */
  opened(): readonly AgentOpenedSkillFile[];
  /** Open `SKILL.md` (default) or a relative file inside an already-opened skill; returns a receipt only. */
  readSkill(input: {
    readonly name: string;
    readonly file?: string;
  }): Promise<AgentReadSkillReceipt>;
  /** Reopen skills from prior successful `read_skill` calls (and optional persisted refs) in their current versions. */
  restore(
    messages: readonly AgentMessage[],
    persisted?: readonly AgentInstructionMissingSkill[],
  ): Promise<AgentInstructionRestoreResult>;
  /**
   * Render instructions as up to two system messages: stable rules/catalog (cached) and
   * per-step opened skill bodies, keeping the cache breakpoint between them.
   */
  systemMessages(
    options?: AgentInstructionSystemMessagesOptions,
  ): readonly AgentModelSystemMessage[];
  /** Runtime tools exposing `read_skill` when at least one skill is in the catalog. */
  readonly runtimeTools: readonly AgentCodingToolDefinition[];
}

interface OpenedEntry extends AgentOpenedSkillFile {
  readonly text: string;
}

const ReadSkillInputSchema = z
  .object({
    name: z.string().min(1),
    file: z.string().min(1).optional(),
  })
  .strict();

function metadataOfOpened(entry: OpenedEntry): AgentOpenedSkillFile {
  return {
    skill: entry.skill,
    file: entry.file,
    path: entry.path,
    sha256: entry.sha256,
    bytes: entry.bytes,
  };
}

function extractRestorableRefs(
  messages: readonly AgentMessage[],
  persisted: readonly AgentInstructionMissingSkill[],
): AgentInstructionMissingSkill[] {
  const ordered: AgentInstructionMissingSkill[] = [];
  const seen = new Set<string>();
  const push = (skill: string, file: string): void => {
    const key = `${skill}\0${file}`;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push({ skill, file });
  };
  for (const ref of persisted) push(ref.skill, ref.file);
  for (const message of messages) {
    if (message.role !== 'assistant' || message.status === 'superseded') continue;
    for (const part of message.parts) {
      if (
        part.type !== 'tool-result' ||
        part.outcome !== 'success' ||
        part.toolName !== 'read_skill'
      ) {
        continue;
      }
      const call = message.parts.find(
        (candidate) => candidate.type === 'tool-call' && candidate.callId === part.callId,
      );
      if (call?.type !== 'tool-call' || call.toolName !== 'read_skill') continue;
      const parsed = ReadSkillInputSchema.safeParse(call.input);
      if (!parsed.success) continue;
      push(parsed.data.name, parsed.data.file ?? 'SKILL.md');
    }
  }
  return ordered;
}

function renderSystemMessages(
  stableRulesAndCatalog: string,
  openedEntries: ReadonlyMap<string, OpenedEntry>,
  options: AgentInstructionSystemMessagesOptions,
): readonly AgentModelSystemMessage[] {
  const stable = [options.preamble?.trim(), stableRulesAndCatalog]
    .filter((section): section is string => Boolean(section && section.length > 0))
    .join('\n\n');
  const openedText = [...openedEntries.values()]
    .map(
      (entry) =>
        `# Loaded skill — ${entry.skill}/${entry.file} (${entry.sha256})\n${entry.text}`,
    )
    .join('\n\n');
  const step = [openedText, options.stepSuffix?.trim()]
    .filter((section): section is string => Boolean(section && section.length > 0))
    .join('\n\n');
  const result: AgentModelSystemMessage[] = [];
  if (stable.length > 0) {
    const cacheControl =
      options.cacheControl === false
        ? undefined
        : (options.cacheControl ?? { type: 'ephemeral' as const });
    result.push({
      role: 'system',
      content: stable,
      ...(cacheControl !== undefined && { cacheControl }),
    });
  }
  if (step.length > 0) result.push({ role: 'system', content: step });
  return result;
}

async function restoreOpenedSkills(
  refs: readonly AgentInstructionMissingSkill[],
  openedEntries: ReadonlyMap<string, OpenedEntry>,
  readSkill: AgentInstructionSnapshot['readSkill'],
): Promise<AgentInstructionRestoreResult> {
  const missing: AgentInstructionMissingSkill[] = [];
  const missingSeen = new Set<string>();
  const recordMissing = (skill: string, file: string): void => {
    const key = `${skill}\0${file}`;
    if (missingSeen.has(key)) return;
    missingSeen.add(key);
    missing.push({ skill, file });
  };
  for (const ref of refs) {
    if (ref.file !== 'SKILL.md' && !openedEntries.has(`${ref.skill}\0SKILL.md`)) {
      try {
        await readSkill({ name: ref.skill, file: 'SKILL.md' });
      } catch (error) {
        if (
          error instanceof AgentInstructionError &&
          (error.code === 'UNKNOWN_SKILL' || error.code === 'NOT_FOUND')
        ) {
          recordMissing(ref.skill, 'SKILL.md');
          continue;
        }
        throw error;
      }
    }
    try {
      await readSkill({ name: ref.skill, file: ref.file });
    } catch (error) {
      if (
        error instanceof AgentInstructionError &&
        (error.code === 'UNKNOWN_SKILL' || error.code === 'NOT_FOUND')
      ) {
        recordMissing(ref.skill, ref.file);
        continue;
      }
      throw error;
    }
  }
  return {
    restored: [...openedEntries.values()].map(metadataOfOpened),
    missing,
  };
}

/**
 * Load rule files and skill catalogs once for a run.
 *
 * Call this at the start of each run so updated rules and skills arrive automatically while
 * staying fixed within the run. Opened skill bodies are injected into the second (step)
 * system message so prompt caching on the stable prefix is preserved.
 */
export async function loadAgentInstructions(
  config: AgentInstructionsConfig = {},
): Promise<AgentInstructionSnapshot> {
  const ruleSources = AgentInstructionSourceSchema.array().parse(config.rules ?? []);
  const skillSources = AgentInstructionSourceSchema.array().parse(config.skills ?? []);
  const limits = AgentInstructionLimitsSchema.parse({
    ...DEFAULT_INSTRUCTION_LIMITS,
    ...config.limits,
  });

  const { rules: loadedRules, totalBytes: ruleBytes } = await loadRuleFiles(
    ruleSources,
    limits,
  );
  const {
    skills: discoveredSkills,
    byName: skillsByName,
    skipped,
    totalBytes: initialTotalBytes,
  } = await loadSkillCatalog(skillSources, limits, ruleBytes);

  const rulesMeta = Object.freeze(
    loadedRules.map(({ path: filePath, sha256, bytes }) => ({
      path: filePath,
      sha256,
      bytes,
    })),
  );
  const catalogMeta = Object.freeze(
    discoveredSkills.map(
      (skill): AgentSkillCatalogEntry => ({
        name: skill.name,
        description: skill.description,
        path: skill.skillMd.path,
        sha256: skill.skillMd.sha256,
        bytes: skill.skillMd.bytes,
      }),
    ),
  );
  const skippedList = Object.freeze([...skipped]);
  const revision = sha256Hex(JSON.stringify([rulesMeta, catalogMeta]));

  const openedEntries = new Map<string, OpenedEntry>();
  const pendingReads = new Map<string, Promise<OpenedEntry>>();
  const cachedFileLists = new Map<string, Promise<readonly string[]>>();
  let openedBytes = initialTotalBytes;

  const listFilesFor = (skill: DiscoveredSkill): Promise<readonly string[]> => {
    let pending = cachedFileLists.get(skill.name);
    if (!pending) {
      pending = listSkillFiles(skill.dirPath, limits);
      cachedFileLists.set(skill.name, pending);
      void pending.catch(() => {
        if (cachedFileLists.get(skill.name) === pending) {
          cachedFileLists.delete(skill.name);
        }
      });
    }
    return pending;
  };

  const readSkill: AgentInstructionSnapshot['readSkill'] = async (input) => {
    const skill = skillsByName.get(input.name);
    if (!skill) {
      throw new AgentInstructionError(
        'UNKNOWN_SKILL',
        input.name,
        `Unknown skill "${input.name}"`,
      );
    }
    const normalizedFile =
      input.file === undefined ? 'SKILL.md' : normalizeSkillRelativePath(input.file);
    if (normalizedFile !== 'SKILL.md' && !openedEntries.has(`${skill.name}\0SKILL.md`)) {
      throw new AgentInstructionError(
        'SKILL_NOT_OPENED',
        normalizedFile,
        `Read SKILL.md for "${skill.name}" before reading "${normalizedFile}"`,
      );
    }
    const files = await listFilesFor(skill);
    const key = `${skill.name}\0${normalizedFile}`;
    let pending = pendingReads.get(key);
    if (!pending) {
      pending = (async (): Promise<OpenedEntry> => {
        const loaded =
          normalizedFile === 'SKILL.md'
            ? skill.skillMd
            : await readSkillRelativeFile(skill.dirPath, normalizedFile, limits);
        if (normalizedFile !== 'SKILL.md') {
          if (openedBytes + loaded.bytes > limits.maxTotalBytes) {
            throw new AgentInstructionError(
              'LIMIT_EXCEEDED',
              normalizedFile,
              `Total instruction bytes exceed maxTotalBytes (${limits.maxTotalBytes})`,
            );
          }
          openedBytes += loaded.bytes;
        }
        const entry: OpenedEntry = {
          skill: skill.name,
          file: normalizedFile,
          path: loaded.path,
          sha256: loaded.sha256,
          bytes: loaded.bytes,
          text: loaded.text,
        };
        openedEntries.set(key, entry);
        return entry;
      })();
      pendingReads.set(key, pending);
      void pending.catch(() => {
        if (pendingReads.get(key) === pending) pendingReads.delete(key);
      });
    }
    const entry = await pending;
    return {
      skill: entry.skill,
      file: entry.file,
      path: entry.path,
      sha256: entry.sha256,
      bytes: entry.bytes,
      revision,
      files: [...files],
    };
  };

  const stableRulesAndCatalog = [
    ...loadedRules.map((rule) => `# Rules — ${rule.path}\n${rule.text}`),
    ...(catalogMeta.length > 0
      ? [
          `# Available skills\n${catalogMeta
            .map(
              (skill) => `- ${skill.name}: ${skill.description}\n  Path: ${skill.path}`,
            )
            .join('\n')}`,
        ]
      : []),
  ].join('\n\n');

  const readSkillTool = defineRuntimeTool({
    name: 'read_skill',
    description:
      'Open a skill from the catalog (SKILL.md first, then relative files inside its folder). The full text is installed into system instructions on the next step; the tool returns only its receipt and file listing.',
    identity: { serviceName: 'harness', action: 'read-skill', method: 'GET' },
    input: ReadSkillInputSchema,
    output: AgentReadSkillReceiptSchema,
    expose: ['AGENT'],
    handler: ({ input }) => readSkill(input),
  });

  return {
    revision,
    rules: rulesMeta,
    catalog: catalogMeta,
    skipped: skippedList,
    opened: () => [...openedEntries.values()].map(metadataOfOpened),
    readSkill,
    restore: (messages, persisted = []) =>
      restoreOpenedSkills(
        extractRestorableRefs(messages, persisted),
        openedEntries,
        readSkill,
      ),
    systemMessages: (options = {}) =>
      renderSystemMessages(stableRulesAndCatalog, openedEntries, options),
    runtimeTools: catalogMeta.length > 0 ? [readSkillTool] : [],
  };
}
