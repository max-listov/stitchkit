/**
 * Transport parity check (`transportParity`) for `checkToolSurface`.
 *
 * Calls the same contract operation across configured HTTP, MCP, AGENT, and CLI
 * surfaces using peer-free drivers (`tool-surface-parity-drivers.ts`), then
 * compares wire JSON data, wire error codes, and application error messages.
 */
import { compareCodeUnits, serializeCanonicalJson } from '../internal/canonical-json';
import type { ServiceDef } from '../server/types';
import { toToolName } from '../tools/names';
import type { ToolSurfaceFinding } from './tool-surface-checks';
import {
  callAgentParityTarget,
  callCliParityTarget,
  callHttpParityTarget,
  callMcpParityTarget,
  type McpSessionState,
  type NormalizedParityOutcome,
  type ToolSurfaceAgentParityTarget,
  type ToolSurfaceCliParityTarget,
  type ToolSurfaceHttpParityTarget,
  type ToolSurfaceMcpParityTarget,
  type ToolSurfaceParityTransport,
} from './tool-surface-parity-drivers';

export type {
  ToolSurfaceAgentParityTarget,
  ToolSurfaceCliParityTarget,
  ToolSurfaceHttpParityTarget,
  ToolSurfaceMcpParityTarget,
  ToolSurfaceParityTransport,
};

/** One cross-transport parity test case executed by `transportParity`. */
export interface ToolSurfaceParityCase {
  readonly name?: string;
  readonly service: string;
  readonly action: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly expect: 'ok' | 'validation_error' | 'app_error';
  readonly expectedCode?: string;
  readonly expectedMessage?: string;
  readonly transports?: readonly ToolSurfaceParityTransport[];
  readonly beforeEach?: () => void | Promise<void>;
}

/** Configuration for Check 5 (`transportParity`). */
export interface ToolSurfaceParityConfig {
  readonly http?: ToolSurfaceHttpParityTarget;
  readonly mcp?: ToolSurfaceMcpParityTarget;
  readonly agent?: ToolSurfaceAgentParityTarget;
  readonly cli?: ToolSurfaceCliParityTarget;
  readonly cases: readonly ToolSurfaceParityCase[];
}

function compareParityOutcomes(
  caseLabel: string,
  testCase: ToolSurfaceParityCase,
  outcomes: readonly NormalizedParityOutcome[],
): ToolSurfaceFinding[] {
  const findings: ToolSurfaceFinding[] = [];
  if (testCase.expect === 'ok') {
    for (const item of outcomes) {
      if (!item.ok) {
        findings.push({
          check: 'transportParity',
          subject: `${caseLabel}:${item.transport}`,
          message: `${item.transport} failed (code=${item.code ?? 'unknown'}, message=${item.message ?? ''}) when case expected ok`,
        });
      }
    }
    const succeeded = outcomes.filter((item) => item.ok);
    const reference = succeeded[0];
    if (reference && succeeded.length >= 2) {
      const expectedCanonical = serializeCanonicalJson(reference.data);
      for (const candidate of succeeded.slice(1)) {
        const actualCanonical = serializeCanonicalJson(candidate.data);
        if (actualCanonical !== expectedCanonical) {
          findings.push({
            check: 'transportParity',
            subject: `${caseLabel}:${reference.transport}/${candidate.transport}`,
            message: `${candidate.transport} returned different wire data than ${reference.transport}: ${actualCanonical} !== ${expectedCanonical}`,
          });
        }
      }
    }
    return findings;
  }

  for (const item of outcomes) {
    if (item.ok) {
      findings.push({
        check: 'transportParity',
        subject: `${caseLabel}:${item.transport}`,
        message: `${item.transport} succeeded when case expected ${testCase.expect}`,
      });
    }
  }
  const failed = outcomes.filter((item) => !item.ok);
  if (testCase.expectedCode !== undefined) {
    for (const item of failed) {
      if (item.code !== testCase.expectedCode) {
        findings.push({
          check: 'transportParity',
          subject: `${caseLabel}:${item.transport}`,
          message: `${item.transport} returned error code "${item.code ?? ''}", expected "${testCase.expectedCode}"`,
        });
      }
    }
  }
  const firstFailed = failed[0];
  if (firstFailed && failed.length >= 2) {
    for (const candidate of failed.slice(1)) {
      if (candidate.code !== firstFailed.code) {
        findings.push({
          check: 'transportParity',
          subject: `${caseLabel}:${firstFailed.transport}/${candidate.transport}`,
          message: `Error code mismatch: ${firstFailed.transport}="${firstFailed.code ?? ''}" vs ${candidate.transport}="${candidate.code ?? ''}"`,
        });
      }
    }
  }

  if (testCase.expect === 'app_error') {
    if (testCase.expectedMessage !== undefined) {
      for (const item of failed) {
        if (item.omittedMessageForStructuredDetails) continue;
        if (item.message !== testCase.expectedMessage) {
          findings.push({
            check: 'transportParity',
            subject: `${caseLabel}:${item.transport}`,
            message: `${item.transport} returned message ${item.message === undefined ? '<missing>' : `"${item.message}"`}, expected "${testCase.expectedMessage}"`,
          });
        }
      }
    }
    const firstWithMessage = failed.find(
      (item) => item.message !== undefined && item.message.length > 0,
    );
    if (firstWithMessage && failed.length >= 2) {
      for (const candidate of failed) {
        if (candidate === firstWithMessage) continue;
        if (candidate.omittedMessageForStructuredDetails) continue;
        if (candidate.message !== firstWithMessage.message) {
          findings.push({
            check: 'transportParity',
            subject: `${caseLabel}:${firstWithMessage.transport}/${candidate.transport}`,
            message: `Application error message mismatch: ${firstWithMessage.transport}="${firstWithMessage.message}" vs ${candidate.transport}=${candidate.message === undefined ? '<missing>' : `"${candidate.message}"`}`,
          });
        }
      }
    }
  }

  return findings;
}

/** Check 5: execute each parity case across every configured transport and compare outcomes. */
export async function runTransportParityCheck(
  services: readonly ServiceDef[],
  config: ToolSurfaceParityConfig,
): Promise<ToolSurfaceFinding[]> {
  const findings: ToolSurfaceFinding[] = [];
  const configured: ToolSurfaceParityTransport[] = [];
  if (config.http) configured.push('HTTP');
  if (config.mcp) configured.push('MCP');
  if (config.agent) configured.push('AGENT');
  if (config.cli) configured.push('CLI');

  if (configured.length < 2) {
    return [
      {
        check: 'transportParity',
        subject: 'transports',
        message: `transportParity requires at least two configured transports, got ${configured.length}`,
      },
    ];
  }
  if (config.cases.length === 0) {
    return [
      {
        check: 'transportParity',
        subject: 'cases',
        message: 'transportParity requires at least one test case',
      },
    ];
  }

  const serviceMap = new Map<string, ServiceDef>(
    services.map((service) => [service.name, service]),
  );
  const mcpState: McpSessionState = { initialized: false, nextId: 1 };

  for (const [index, testCase] of config.cases.entries()) {
    const opKey = `${testCase.service}.${testCase.action}`;
    const caseLabel = testCase.name
      ? `${testCase.name} (${opKey})`
      : `${opKey}#${index + 1}`;
    const service = serviceMap.get(testCase.service);
    const methodDef = service?.methods[testCase.action];
    if (!service || !methodDef) {
      findings.push({
        check: 'transportParity',
        subject: caseLabel,
        message: `Unknown contract operation "${opKey}" in transportParity case`,
      });
      continue;
    }

    const toolName = methodDef.toolName ?? toToolName(service.name, testCase.action);
    const toolArgs: Record<string, unknown> = {
      ...(testCase.params ?? {}),
      ...(testCase.args ?? {}),
    };
    const requested = testCase.transports ?? configured;
    const uniqueTransports: ToolSurfaceParityTransport[] = [];
    const seenTransports = new Set<ToolSurfaceParityTransport>();
    for (const transport of requested) {
      if (seenTransports.has(transport)) {
        findings.push({
          check: 'transportParity',
          subject: `${caseLabel}:${transport}`,
          message: `Duplicate transport "${transport}" in transportParity case`,
        });
        continue;
      }
      seenTransports.add(transport);
      uniqueTransports.push(transport);
    }
    if (uniqueTransports.length < 2) {
      findings.push({
        check: 'transportParity',
        subject: `${caseLabel}:transports`,
        message: `transportParity case requires at least two distinct transports, got ${uniqueTransports.length}`,
      });
      continue;
    }
    const transports = uniqueTransports.sort(compareCodeUnits);
    const outcomes: NormalizedParityOutcome[] = [];

    for (const transport of transports) {
      if (testCase.beforeEach) await testCase.beforeEach();
      if (transport === 'HTTP') {
        if (!config.http) {
          findings.push({
            check: 'transportParity',
            subject: `${caseLabel}:HTTP`,
            message:
              'HTTP transport requested by case but not configured in transportParity',
          });
          continue;
        }
        outcomes.push(
          await callHttpParityTarget(
            config.http,
            service,
            testCase.action,
            methodDef,
            testCase.params ?? {},
            testCase.args ?? {},
          ),
        );
      } else if (transport === 'MCP') {
        if (!config.mcp) {
          findings.push({
            check: 'transportParity',
            subject: `${caseLabel}:MCP`,
            message:
              'MCP transport requested by case but not configured in transportParity',
          });
          continue;
        }
        outcomes.push(
          await callMcpParityTarget(config.mcp, mcpState, toolName, toolArgs),
        );
      } else if (transport === 'AGENT') {
        if (!config.agent) {
          findings.push({
            check: 'transportParity',
            subject: `${caseLabel}:AGENT`,
            message:
              'AGENT transport requested by case but not configured in transportParity',
          });
          continue;
        }
        outcomes.push(await callAgentParityTarget(config.agent, toolName, toolArgs));
      } else if (transport === 'CLI') {
        if (!config.cli) {
          findings.push({
            check: 'transportParity',
            subject: `${caseLabel}:CLI`,
            message:
              'CLI transport requested by case but not configured in transportParity',
          });
          continue;
        }
        outcomes.push(await callCliParityTarget(config.cli, toolName, toolArgs));
      }
    }

    findings.push(...compareParityOutcomes(caseLabel, testCase, outcomes));
  }

  return findings;
}
