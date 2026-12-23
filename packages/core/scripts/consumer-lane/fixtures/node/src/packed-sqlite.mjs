// biome-ignore-all lint/plugin/no-unapproved-dynamic-import: which entrypoint an installed program loads depends on the runtime it was started in.
/**
 * The SQLite store as the guide constructs it, under either runtime.
 *
 * `createBunSqliteAgentRuntimeStore` / `createNodeSqliteAgentRuntimeStore`
 * return the handle whose `host` the companions take — the documented path,
 * not a copy of the package's own adapter.
 */
const sqliteModule = process.versions.bun
  ? await import('stitchkit/agent-runtime/sqlite/bun')
  : await import('stitchkit/agent-runtime/sqlite/node');

export function packedSqlite(filename = ':memory:') {
  const handle = process.versions.bun
    ? sqliteModule.createBunSqliteAgentRuntimeStore({ filename })
    : sqliteModule.createNodeSqliteAgentRuntimeStore({ filename });
  return { handle };
}

export async function rawDatabase(filename) {
  const Database = process.versions.bun
    ? (await import('bun:sqlite')).Database
    : (await import('node:sqlite')).DatabaseSync;
  return new Database(filename);
}

export function proof(name, ok, detail) {
  if (ok) {
    console.log(`packed ${name}: ok`);
    return;
  }
  console.error(`[${name}] ${detail}`);
  process.exitCode = 1;
}
