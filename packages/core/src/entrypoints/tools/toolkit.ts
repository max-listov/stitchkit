/**
 * `stitchkit/tools/toolkit` — context-pinned tool mounts over MCP, peer-free
 * agent tools (`mountAgentTools`), and CLI (`createCli`).
 *
 * Requires only `@modelcontextprotocol/server` as an optional peer (for its MCP
 * methods) and stays free of the `ai` peer in both runtime JS and `.d.ts`
 * declarations. Callers that need a Vercel AI SDK `ToolSet` use `mountAgent`
 * from `stitchkit/tools/agent`. → ADR 0284, ADR 0338.
 */
export { createToolkit, type Toolkit, type ToolkitConfig } from '../../tools/toolkit';
