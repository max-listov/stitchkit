import { EXT_APPS_BUNDLE_PLACEHOLDER, inlineMcpAppBundle } from 'stitchkit/tools/mcp';

// The installed MCP Apps runtime is inlined into a widget the way a server serves it.
const html = inlineMcpAppBundle(
  `<script type="module">${EXT_APPS_BUNDLE_PLACEHOLDER}</script>`,
);
if (html.includes(EXT_APPS_BUNDLE_PLACEHOLDER) || !html.includes('globalThis.ExtApps'))
  throw new Error(`the MCP Apps runtime was not inlined: ${html.slice(-200)}`);
console.log('mcp apps consumer: ok');
