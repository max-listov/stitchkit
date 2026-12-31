/**
 * Modules of Node that few programs reach, asked for at their first use. An import at the top of a file
 * loads them for everyone: `node:http` alone weighs as much as Zod, and a server on Bun never calls it.
 */
export const nodeChildProcess = () => process.getBuiltinModule('node:child_process');
export const nodeDns = () => process.getBuiltinModule('node:dns/promises');
export const nodeHttp = () => process.getBuiltinModule('node:http');
export const nodeHttps = () => process.getBuiltinModule('node:https');
export const nodeNet = () => process.getBuiltinModule('node:net');
export const nodeZlib = () => process.getBuiltinModule('node:zlib');
