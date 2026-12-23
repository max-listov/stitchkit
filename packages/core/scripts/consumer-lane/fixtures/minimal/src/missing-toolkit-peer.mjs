// biome-ignore-all lint/plugin/no-unapproved-dynamic-import: an installed entrypoint is loaded inside the check that judges how it loads.
// This fixture intentionally omits the MCP server peer. Static ESM resolution
// must fail at the opted-in toolkit boundary and name the exact package whose
// install command is documented in the feature-to-peer matrix.
await import('stitchkit/tools/toolkit');
