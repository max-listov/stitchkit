// biome-ignore-all lint/plugin/no-unapproved-dynamic-import: an installed entrypoint is loaded inside the check that judges how it loads.
// The Google adapter is the only entrypoint that owns this optional peer.
// Importing it without opting in must fail with the exact missing package.
await import('stitchkit/google');
