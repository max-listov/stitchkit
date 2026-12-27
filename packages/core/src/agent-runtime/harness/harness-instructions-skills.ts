import type { Dirent } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseSkillFrontmatter } from './harness-instructions-frontmatter';
import {
  AgentInstructionError,
  type AgentInstructionLimits,
  type AgentInstructionSource,
  errorDetail,
  isAbsenceError,
  isContainedWithin,
  type LoadedTextFile,
  readRuleSource,
  readValidatedTextFile,
} from './harness-instructions-io';

export interface DiscoveredSkill {
  readonly name: string;
  readonly description: string;
  readonly dirPath: string;
  readonly skillMd: LoadedTextFile;
}

export async function loadRuleFiles(
  sources: readonly AgentInstructionSource[],
  limits: AgentInstructionLimits,
): Promise<{ rules: LoadedTextFile[]; totalBytes: number }> {
  const rules: LoadedTextFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const source of sources) {
    const file = await readRuleSource(source, limits);
    if (!file) continue;
    if (seen.has(file.path)) {
      throw new AgentInstructionError(
        'DUPLICATE_RULE',
        file.path,
        `Rule file "${file.path}" is declared more than once`,
      );
    }
    seen.add(file.path);
    totalBytes += file.bytes;
    if (totalBytes > limits.maxTotalBytes) {
      throw new AgentInstructionError(
        'LIMIT_EXCEEDED',
        file.path,
        `Total instruction bytes (${totalBytes}) exceed maxTotalBytes (${limits.maxTotalBytes})`,
      );
    }
    rules.push(file);
  }
  return { rules, totalBytes };
}

export async function loadSkillCatalog(
  sources: readonly AgentInstructionSource[],
  limits: AgentInstructionLimits,
  initialBytes: number,
): Promise<{
  skills: DiscoveredSkill[];
  byName: Map<string, DiscoveredSkill>;
  skipped: string[];
  totalBytes: number;
}> {
  const byName = new Map<string, DiscoveredSkill>();
  const skills: DiscoveredSkill[] = [];
  const skipped: string[] = [];
  let totalBytes = initialBytes;
  for (const source of sources) {
    const found = await discoverSkillsInRoot(source, limits);
    skipped.push(...found.skipped);
    for (const skill of found.skills) {
      const existing = byName.get(skill.name);
      if (existing) {
        throw new AgentInstructionError(
          'DUPLICATE_SKILL',
          skill.skillMd.path,
          `Duplicate skill "${skill.name}" (already declared at ${existing.skillMd.path})`,
        );
      }
      totalBytes += skill.skillMd.bytes;
      if (totalBytes > limits.maxTotalBytes) {
        throw new AgentInstructionError(
          'LIMIT_EXCEEDED',
          skill.skillMd.path,
          `Total instruction bytes (${totalBytes}) exceed maxTotalBytes (${limits.maxTotalBytes})`,
        );
      }
      byName.set(skill.name, skill);
      skills.push(skill);
      if (skills.length > limits.maxSkills) {
        throw new AgentInstructionError(
          'LIMIT_EXCEEDED',
          skill.skillMd.path,
          `Skill count (${skills.length}) exceeds maxSkills (${limits.maxSkills})`,
        );
      }
    }
  }
  return { skills, byName, skipped, totalBytes };
}

export async function discoverSkillsInRoot(
  source: AgentInstructionSource,
  limits: AgentInstructionLimits,
): Promise<{ skills: DiscoveredSkill[]; skipped: string[] }> {
  if (!path.isAbsolute(source.path)) {
    throw new AgentInstructionError(
      'INVALID_PATH',
      source.path,
      'Skills directory path must be absolute',
    );
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(source.path);
  } catch (error) {
    if (source.optional && isAbsenceError(error)) return { skills: [], skipped: [] };
    throw new AgentInstructionError(
      isAbsenceError(error) ? 'NOT_FOUND' : 'UNREADABLE',
      source.path,
      errorDetail(error),
      error,
    );
  }
  let entries: Dirent[];
  try {
    const info = await stat(canonicalRoot);
    if (!info.isDirectory()) {
      throw new AgentInstructionError(
        'INVALID_PATH',
        source.path,
        'Skills source path must point to a directory',
      );
    }
    entries = await readdir(canonicalRoot, { withFileTypes: true });
  } catch (error) {
    if (error instanceof AgentInstructionError) throw error;
    throw new AgentInstructionError('UNREADABLE', source.path, errorDetail(error), error);
  }
  const visible = entries
    .filter((entry) => !entry.name.startsWith('.'))
    .sort((left, right) => left.name.localeCompare(right.name));
  const skills: DiscoveredSkill[] = [];
  const skipped: string[] = [];

  for (const entry of visible) {
    const entryPath = path.join(canonicalRoot, entry.name);
    let realEntry: string;
    try {
      realEntry = await realpath(entryPath);
    } catch (error) {
      throw new AgentInstructionError(
        isAbsenceError(error) ? 'NOT_FOUND' : 'UNREADABLE',
        entryPath,
        errorDetail(error),
        error,
      );
    }
    if (!isContainedWithin(canonicalRoot, realEntry)) {
      throw new AgentInstructionError(
        'OUTSIDE_ROOT',
        entryPath,
        'Skill entry symlink resolves outside its skills directory',
      );
    }
    const entryInfo = await stat(realEntry);
    if (!entryInfo.isDirectory()) {
      skipped.push(entryPath);
      continue;
    }
    const skillMdCandidate = path.join(realEntry, 'SKILL.md');
    let realSkillMd: string;
    try {
      realSkillMd = await realpath(skillMdCandidate);
    } catch (error) {
      if (isAbsenceError(error)) {
        skipped.push(entryPath);
        continue;
      }
      throw new AgentInstructionError(
        'UNREADABLE',
        skillMdCandidate,
        errorDetail(error),
        error,
      );
    }
    if (!isContainedWithin(realEntry, realSkillMd)) {
      throw new AgentInstructionError(
        'OUTSIDE_ROOT',
        skillMdCandidate,
        'SKILL.md symlink resolves outside its skill directory',
      );
    }
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(entry.name)) {
      throw new AgentInstructionError(
        'INVALID_PATH',
        entryPath,
        `Invalid skill directory name "${entry.name}"`,
      );
    }
    const skillMd = await readValidatedTextFile(realSkillMd, limits.maxFileBytes);
    const meta = parseSkillFrontmatter(skillMd.text, entry.name, realSkillMd);
    skills.push({
      name: meta.name,
      description: meta.description,
      dirPath: realEntry,
      skillMd,
    });
  }
  return { skills, skipped };
}

export function normalizeSkillRelativePath(rawFile: string): string {
  if (rawFile.length === 0 || rawFile.includes('\0') || rawFile.includes('\\')) {
    throw new AgentInstructionError(
      'INVALID_PATH',
      rawFile,
      'Skill file path must be a non-empty relative POSIX path',
    );
  }
  if (path.isAbsolute(rawFile)) {
    throw new AgentInstructionError(
      'INVALID_PATH',
      rawFile,
      'Skill file path must be relative',
    );
  }
  const parts = rawFile.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw new AgentInstructionError(
        'INVALID_PATH',
        rawFile,
        'Skill file path cannot contain empty, "." or ".." segments',
      );
    }
    if (part.startsWith('.')) {
      throw new AgentInstructionError(
        'HIDDEN_PATH',
        rawFile,
        'Hidden files and directories inside a skill are not readable',
      );
    }
  }
  return parts.join('/');
}

export async function readSkillRelativeFile(
  skillDir: string,
  relativeFile: string,
  limits: AgentInstructionLimits,
): Promise<LoadedTextFile> {
  const normalized = normalizeSkillRelativePath(relativeFile);
  const resolved = path.resolve(skillDir, normalized);
  let canonical: string;
  try {
    canonical = await realpath(resolved);
  } catch (error) {
    throw new AgentInstructionError(
      isAbsenceError(error) ? 'NOT_FOUND' : 'UNREADABLE',
      normalized,
      errorDetail(error),
      error,
    );
  }
  if (!isContainedWithin(skillDir, canonical)) {
    throw new AgentInstructionError(
      'OUTSIDE_ROOT',
      normalized,
      'Skill file symlink resolves outside its skill directory',
    );
  }
  return readValidatedTextFile(canonical, limits.maxFileBytes, normalized);
}

/** Enumerate readable files inside one skill directory; symlinks escaping the folder are refused loudly. */
export async function listSkillFiles(
  skillDir: string,
  limits: AgentInstructionLimits,
): Promise<readonly string[]> {
  const results: string[] = [];
  const visitedDirs = new Set<string>([skillDir]);

  const walk = async (dirPath: string, prefix: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch (error) {
      throw new AgentInstructionError(
        'UNREADABLE',
        prefix || skillDir,
        errorDetail(error),
        error,
      );
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dirPath, entry.name);
      let realTarget: string;
      try {
        realTarget = await realpath(full);
      } catch (error) {
        throw new AgentInstructionError(
          'UNREADABLE',
          rel,
          `Broken or unreadable entry inside skill directory: ${errorDetail(error)}`,
          error,
        );
      }
      if (!isContainedWithin(skillDir, realTarget)) {
        throw new AgentInstructionError(
          'OUTSIDE_ROOT',
          rel,
          'Symbolic link points outside the skill directory',
        );
      }
      const info = await stat(realTarget);
      if (info.isDirectory()) {
        if (depth >= limits.maxDepth) {
          throw new AgentInstructionError(
            'LIMIT_EXCEEDED',
            rel,
            `Skill directory depth exceeds maxDepth (${limits.maxDepth})`,
          );
        }
        if (visitedDirs.has(realTarget)) {
          throw new AgentInstructionError(
            'INVALID_PATH',
            rel,
            'Symbolic link cycle inside skill directory',
          );
        }
        visitedDirs.add(realTarget);
        try {
          await walk(realTarget, rel, depth + 1);
        } finally {
          visitedDirs.delete(realTarget);
        }
      } else if (info.isFile()) {
        results.push(rel);
        if (results.length > limits.maxSkillFiles) {
          throw new AgentInstructionError(
            'LIMIT_EXCEEDED',
            rel,
            `Skill file count exceeds maxSkillFiles (${limits.maxSkillFiles})`,
          );
        }
      }
    }
  };

  await walk(skillDir, '', 0);
  return Object.freeze(results.sort());
}
