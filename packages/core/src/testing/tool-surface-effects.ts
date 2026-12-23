/**
 * Check 8 (`operationEffects`) for `checkToolSurface`: require an explicit
 * `effect: 'read' | 'write'` on every `POST`, `PUT`, `PATCH`, and `DELETE`
 * operation across contract services, `mcpSurfaces`, and `runtimeTools`, with
 * an optional reasoned ratchet registry (`debts`).
 */
import type { HttpMethod } from '../contract/define';
import {
  type OperationEffect,
  OperationEffectSchema,
} from '../contract/operation-effect';
import { compareCodeUnits } from '../internal/canonical-json';
import { isRecord } from '../internal/typed';
import type { ServiceDef } from '../server/types';
import type { SurfaceRuntimeToolDefinition } from '../tools/internal/surface-projector';
import {
  collectSurfaceOperations,
  type ToolSurfaceFinding,
  type ToolSurfaceMcpSurface,
} from './tool-surface-checks';

/** Configuration for the `operationEffects` check. */
export interface ToolSurfaceOperationEffectsConfig {
  /** Reasoned ratchet debts for non-`GET`/`HEAD` operations (`service.action` → non-empty reason) that do not yet declare `effect`. */
  readonly debts: Readonly<Record<string, string>>;
}

const VALID_HTTP_METHODS = new Set<string>([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);
const EFFECT_REQUIRED_METHODS = new Set<HttpMethod>(['POST', 'PUT', 'PATCH', 'DELETE']);

function isHttpMethod(value: unknown): value is HttpMethod {
  return typeof value === 'string' && VALID_HTTP_METHODS.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function effectFinding(
  subject: string,
  message: string,
  hint?: string,
): ToolSurfaceFinding {
  return {
    check: 'operationEffects',
    subject,
    message,
    ...(hint !== undefined && { hint }),
  };
}

interface ParsedDebtsResult {
  readonly ok: boolean;
  readonly debts: Map<string, string>;
  readonly findings: ToolSurfaceFinding[];
}

function parseOperationEffectsDebts(rawConfig: unknown): ParsedDebtsResult {
  const debts = new Map<string, string>();
  const findings: ToolSurfaceFinding[] = [];
  if (rawConfig === true) {
    return { ok: true, debts, findings };
  }
  if (!isPlainObject(rawConfig)) {
    findings.push(
      effectFinding(
        'operationEffects',
        'Invalid operationEffects config: expected true or { debts }',
        'Pass operationEffects: true or operationEffects: { debts: { "service.action": "reason" } }.',
      ),
    );
    return { ok: false, debts, findings };
  }

  const unknownKeys = Object.keys(rawConfig)
    .filter((key) => key !== 'debts')
    .sort(compareCodeUnits);
  if (unknownKeys.length > 0) {
    findings.push(
      effectFinding(
        'operationEffects',
        `Invalid operationEffects config: unknown key${unknownKeys.length === 1 ? '' : 's'} ${unknownKeys.map((key) => `"${key}"`).join(', ')} (expected only "debts")`,
        'Remove unknown keys from operationEffects; only "debts" is accepted.',
      ),
    );
  }

  if (!Object.hasOwn(rawConfig, 'debts') || !isPlainObject(rawConfig.debts)) {
    findings.push(
      effectFinding(
        'operationEffects',
        'Invalid operationEffects config: "debts" must be a plain object mapping "service.action" to a non-empty reason',
        'Provide operationEffects: { debts: { "service.action": "reason" } } or use operationEffects: true.',
      ),
    );
    return { ok: false, debts, findings };
  }

  const sortedEntries = Object.entries(rawConfig.debts).sort(([left], [right]) =>
    compareCodeUnits(left, right),
  );
  for (const [entry, reason] of sortedEntries) {
    if (entry.trim().length === 0) {
      findings.push(
        effectFinding(
          'debts',
          'operationEffects debt key must be a non-empty "service.action" string',
          'Remove the empty key from operationEffects.debts.',
        ),
      );
      continue;
    }
    if (typeof reason !== 'string') {
      debts.set(entry, '');
      findings.push(
        effectFinding(
          entry,
          `operationEffects debt "${entry}" must map to a non-empty string reason (got ${reason === null ? 'null' : typeof reason})`,
          `Set a non-empty string reason for "${entry}" in operationEffects.debts.`,
        ),
      );
      continue;
    }
    debts.set(entry, reason);
    if (reason.trim().length === 0) {
      findings.push(
        effectFinding(
          entry,
          `operationEffects debt "${entry}" must state a non-empty reason`,
          `Explain why "${entry}" does not yet declare effect, or declare effect: 'read' | 'write'.`,
        ),
      );
    }
  }

  return { ok: true, debts, findings };
}

/** Check 8: every `POST`/`PUT`/`PATCH`/`DELETE` declares explicit `effect: 'read' | 'write'` (or sits in `debts`). */
export function runOperationEffectsCheck(
  services: readonly ServiceDef[],
  runtimeTools: readonly SurfaceRuntimeToolDefinition[],
  config: true | ToolSurfaceOperationEffectsConfig,
  mcpSurfaces?: Readonly<Record<string, ToolSurfaceMcpSurface>>,
): ToolSurfaceFinding[] {
  const parsed = parseOperationEffectsDebts(config);
  const findings = parsed.findings;
  if (!parsed.ok) return findings;

  const debtsMap = parsed.debts;
  const allLiveOps = new Map<string, HttpMethod | undefined>();

  for (const op of collectSurfaceOperations(services, runtimeTools, mcpSurfaces)) {
    const rawMethod: unknown = op.methodDef
      ? op.methodDef.method
      : op.runtimeDef?.identity.method;
    if (!isHttpMethod(rawMethod)) {
      allLiveOps.set(op.key, undefined);
      findings.push(
        effectFinding(
          op.key,
          `Operation "${op.key}" has missing or invalid HTTP method "${String(rawMethod)}"`,
          'Declare a valid HTTP method ("GET", "HEAD", "POST", "PUT", "PATCH", or "DELETE") on the operation.',
        ),
      );
      continue;
    }

    allLiveOps.set(op.key, rawMethod);

    const rawEffect: unknown = op.methodDef
      ? op.methodDef.effect
      : op.runtimeDef?.identity.effect;
    let parsedEffect: OperationEffect | undefined;
    if (rawEffect !== undefined) {
      const effectResult = OperationEffectSchema.safeParse(rawEffect);
      if (!effectResult.success) {
        const hint = EFFECT_REQUIRED_METHODS.has(rawMethod)
          ? `Declare effect: 'read' or effect: 'write' on "${op.key}".`
          : `Declare effect: 'read' or effect: 'write' (or omit effect on ${rawMethod}).`;
        findings.push(
          effectFinding(
            op.key,
            `${rawMethod} operation "${op.key}" has invalid effect "${String(rawEffect)}" — expected "read" or "write"`,
            hint,
          ),
        );
        continue;
      }
      parsedEffect = effectResult.data;
    }

    if (!EFFECT_REQUIRED_METHODS.has(rawMethod)) continue;

    const inDebts = debtsMap.has(op.key);
    if (parsedEffect !== undefined) {
      if (inDebts) {
        findings.push(
          effectFinding(
            op.key,
            `${rawMethod} operation "${op.key}" now declares effect: '${parsedEffect}' and must be removed from operationEffects.debts`,
            `Remove "${op.key}" from operationEffects.debts.`,
          ),
        );
      }
      continue;
    }

    if (!inDebts) {
      findings.push(
        effectFinding(
          op.key,
          `${rawMethod} operation "${op.key}" must declare an explicit effect: 'read' | 'write'`,
          `Declare effect: 'read' or effect: 'write' on "${op.key}", or record a reasoned entry in operationEffects.debts.`,
        ),
      );
    }
  }

  for (const entry of [...debtsMap.keys()].sort(compareCodeUnits)) {
    if (!allLiveOps.has(entry)) {
      findings.push(
        effectFinding(
          entry,
          `Stale or unknown operationEffects debt entry "${entry}"`,
          `Remove "${entry}" from operationEffects.debts.`,
        ),
      );
      continue;
    }
    const method = allLiveOps.get(entry);
    if (method === 'GET') {
      findings.push(
        effectFinding(
          entry,
          `GET operation "${entry}" does not belong in operationEffects.debts — audit GET operations in getReads instead`,
          `Remove "${entry}" from operationEffects.debts and track it in getReads.`,
        ),
      );
    } else if (method === 'HEAD') {
      findings.push(
        effectFinding(
          entry,
          `HEAD operation "${entry}" does not require an entry in operationEffects.debts`,
          `Remove "${entry}" from operationEffects.debts.`,
        ),
      );
    }
  }

  return findings;
}
