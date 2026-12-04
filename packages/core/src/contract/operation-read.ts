import type { HttpMethod } from './define';
import type { OperationEffect } from './operation-effect';
import type { EndpointToolAnnotations } from './tool-options';

/** The minimal contract/tool metadata used to decide whether an operation only reads. */
export interface OperationReadClassification {
  readonly method: HttpMethod;
  readonly effect?: OperationEffect;
  readonly annotations?: EndpointToolAnnotations;
  /** Optional nested contract endpoint tool group (`endpoint.tool.annotations`). */
  readonly tool?: { readonly annotations?: EndpointToolAnnotations };
}

/**
 * Single canonical rule answering "does this operation only read?" across HTTP
 * client network-failure replay, MCP `readOnlyHint` publication, CLI
 * refused-view withholding, and tool surface gates (ADR 0345).
 *
 * Never throws so foreign discovered MCP tools with arbitrary annotation
 * combinations can be classified safely:
 * 1. `effect === 'write'` returns `false` (even on `GET` / `HEAD`).
 * 2. `annotations?.destructiveHint === true` returns `false`.
 * 3. Explicit `annotations?.readOnlyHint` decides in either direction.
 * 4. `effect === 'read'` returns `true`.
 * 5. Otherwise `GET` and `HEAD` default to read-only.
 */
export function isReadOnlyOperation(operation: OperationReadClassification): boolean {
  if (operation.effect === 'write') return false;
  const annotations = operation.annotations ?? operation.tool?.annotations;
  if (annotations?.destructiveHint === true) return false;
  if (annotations?.readOnlyHint !== undefined) return annotations.readOnlyHint;
  if (operation.effect === 'read') return true;
  return operation.method === 'GET' || operation.method === 'HEAD';
}

/**
 * Refuse direct contradictions between `effect` and `tool.annotations` at
 * declaration time (`defineContract`, `defineRuntimeTool`,
 * `runtimeToolMountable`).
 *
 * Leaves `GET` + `readOnlyHint: false` without `effect` valid so existing
 * mutating `GET` endpoints still opt out of both MCP read-only hints and client
 * replay without breaking tracked migration debt.
 */
export function assertOperationReadConsistency(
  subject: string,
  effect: OperationEffect | undefined,
  annotations: EndpointToolAnnotations | undefined,
  annotationsPath: 'tool.annotations' | 'annotations' = 'tool.annotations',
): void {
  if (effect === undefined || annotations === undefined) return;
  if (effect === 'read' && annotations.readOnlyHint === false) {
    throw new Error(
      `${subject} contradicts itself: effect "read" cannot be combined with ${annotationsPath}.readOnlyHint: false`,
    );
  }
  if (effect === 'write' && annotations.readOnlyHint === true) {
    throw new Error(
      `${subject} contradicts itself: effect "write" cannot be combined with ${annotationsPath}.readOnlyHint: true`,
    );
  }
  if (effect === 'read' && annotations.destructiveHint === true) {
    throw new Error(
      `${subject} contradicts itself: effect "read" cannot be combined with ${annotationsPath}.destructiveHint: true`,
    );
  }
}
