/**
 * The server requests of the Codex app-server protocol the driver answers — command,
 * file-change and permission approvals, user input, MCP elicitation — and the decisions
 * it answers them with. The rest of the protocol slice is `protocol.ts`.
 */
import { z } from 'zod';
import { JsonRpcValueSchema } from '../json-rpc-peer';

/** Loose Zod schema for `item/commandExecution/requestApproval` and `item/fileChange/requestApproval` params. */
export const CodexApprovalParamsSchema = z.looseObject({
  threadId: z.string().optional(),
  turnId: z.string().optional(),
  itemId: z.string(),
  command: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  grantRoot: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
  approvalId: z.string().nullable().optional(),
  startedAtMs: z.number().int().nullable().optional(),
  commandActions: z.array(JsonRpcValueSchema).nullable().optional(),
  availableDecisions: z.array(JsonRpcValueSchema).nullable().optional(),
});

/** Loose Zod schema for one option inside a `item/tool/requestUserInput` question. */
export const CodexUserInputOptionSchema = z.looseObject({
  label: z.string(),
  description: z.string(),
});

/** Loose Zod schema for one question inside `item/tool/requestUserInput`. */
export const CodexUserInputQuestionSchema = z.looseObject({
  id: z.string(),
  question: z.string(),
  header: z.string(),
  isOther: z.boolean().optional(),
  isSecret: z.boolean().optional(),
  options: z.array(CodexUserInputOptionSchema).nullable().optional(),
});

/** Loose Zod schema for `item/tool/requestUserInput` server request params. */
export const CodexUserInputParamsSchema = z.looseObject({
  threadId: z.string().optional(),
  turnId: z.string().optional(),
  itemId: z.string(),
  questions: z.array(CodexUserInputQuestionSchema),
});

/** Answers to `item/tool/requestUserInput`: question id → the chosen answers. */
export const CodexUserInputAnswersSchema = z.record(
  z.string(),
  z.strictObject({ answers: z.array(z.string()) }),
);

/** Permission profile requested or granted on `item/permissions/requestApproval`. */
export const CodexPermissionProfileSchema = z.looseObject({
  fileSystem: JsonRpcValueSchema.nullable().optional(),
  network: JsonRpcValueSchema.nullable().optional(),
});

/** Parameters of Codex `item/permissions/requestApproval` (0.171.0). */
export const CodexPermissionsApprovalParamsSchema = z.looseObject({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string(),
  cwd: z.string(),
  permissions: CodexPermissionProfileSchema,
  startedAtMs: z.number().int(),
  reason: z.string().nullable().optional(),
  environmentId: z.string().nullable().optional(),
});

const CodexMcpElicitationBaseFields = {
  serverName: z.string(),
  threadId: z.string(),
  turnId: z.string().nullable().optional(),
  environmentId: z.string().nullable().optional(),
  message: z.string(),
  _meta: JsonRpcValueSchema.optional(),
};

const CodexMcpElicitationFormSchemaSchema = z.looseObject({
  type: z.literal('object'),
  properties: z.record(z.string(), JsonRpcValueSchema),
  required: z.array(z.string()).nullable().optional(),
  $schema: z.string().nullable().optional(),
});

/** Parameters of Codex `mcpServer/elicitation/request` across all four `oneOf` modes (0.171.0). */
export const CodexMcpElicitationParamsSchema = z.discriminatedUnion('mode', [
  z.looseObject({
    ...CodexMcpElicitationBaseFields,
    mode: z.literal('form'),
    requestedSchema: CodexMcpElicitationFormSchemaSchema,
  }),
  z.looseObject({
    ...CodexMcpElicitationBaseFields,
    mode: z.literal('openai/form'),
    requestedSchema: JsonRpcValueSchema,
  }),
  z.looseObject({
    ...CodexMcpElicitationBaseFields,
    mode: z.literal('openaiForm'),
    requestedSchema: JsonRpcValueSchema,
  }),
  z.looseObject({
    ...CodexMcpElicitationBaseFields,
    mode: z.literal('url'),
    elicitationId: z.string(),
    url: z.string(),
  }),
]);

/** Elicitation request mode discriminated by Codex `mcpServer/elicitation/request`. */
export type CodexMcpElicitationMode = z.infer<
  typeof CodexMcpElicitationParamsSchema
>['mode'];

/** Answer payload for `mcpServer/elicitation/request`, matching `McpServerElicitationRequestResponse`. */
export const CodexMcpElicitationAnswerSchema = z.strictObject({
  action: z.enum(['accept', 'decline', 'cancel']),
  content: JsonRpcValueSchema.optional(),
  _meta: JsonRpcValueSchema.optional(),
});

/** Server requests the driver answers; every other is refused `-32601`. */
export const CODEX_APPROVAL_REQUESTS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
]);
export const CODEX_PERMISSIONS_APPROVAL_REQUEST = 'item/permissions/requestApproval';
export const CODEX_INPUT_REQUEST = 'item/tool/requestUserInput';
export const CODEX_ELICITATION_REQUEST = 'mcpServer/elicitation/request';

/**
 * The decisions the driver answers an approval with, the same for a command and a file
 * change: `deny` lets the agent continue the turn, `interrupted` interrupts it at once.
 */
export const CODEX_APPROVAL_DECISION = {
  approve: 'accept',
  approveForSession: 'acceptForSession',
  deny: 'decline',
  interrupted: 'cancel',
} as const;
