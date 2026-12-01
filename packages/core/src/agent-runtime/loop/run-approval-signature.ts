/**
 * The signature of a tool-approval request: the persisted form of a tool input, its canonical
 * JSON, and the HMAC-SHA256 a continuation must carry back (byte-compatible with AI SDK v1).
 */
import type { z } from 'zod';
import { jsonValue } from '../runtime-internals';

const encoder = new TextEncoder();

/** Refuse an empty or non-byte/non-string `loop.toolApprovalSecret` before any signing happens. */
export function assertToolApprovalSecret(secret: string | Uint8Array | undefined): void {
  if (secret === undefined) return;
  if (typeof secret === 'string') {
    if (secret.length === 0) {
      throw new TypeError('loop.toolApprovalSecret must not be empty');
    }
    return;
  }
  if (secret instanceof Uint8Array) {
    if (secret.byteLength === 0) {
      throw new TypeError('loop.toolApprovalSecret must not be empty');
    }
    return;
  }
  throw new TypeError('loop.toolApprovalSecret must be a non-empty string or Uint8Array');
}

/** Normalize a parsed tool input into the exact JSON value persisted in `tool-call` and signed in HMACs. */
export function normalizePersistedToolInput(
  value: unknown,
): z.infer<ReturnType<typeof z.json>> {
  if (value === undefined) return null;
  try {
    const serialized = JSON.stringify(value);
    if (serialized !== undefined) return jsonValue(JSON.parse(serialized));
  } catch {
    // Fall through to jsonValue for non-JSON values (e.g. BigInt, circular references).
  }
  return jsonValue(value);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index] ?? 0);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function base64UrlToBytes(encoded: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) return undefined;
  const padded = encoded.replaceAll('-', '+').replaceAll('_', '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  try {
    const binary = atob(padded + '='.repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return undefined;
  }
}

/**
 * Deterministic JSON serialization byte-compatible with AI SDK tool-approval HMACs:
 * object keys are sorted and keys whose value is `undefined` are retained as `"k":undefined`,
 * while array elements equal to `undefined` serialize as `null`.
 */
export function canonicalApprovalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return value === undefined ? 'undefined' : JSON.stringify(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'null' : JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalApprovalJson(item))).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalApprovalJson(Reflect.get(value, key))}`).join(',')}}`;
}

export function comparableApprovalJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    const serialized = JSON.stringify(value);
    if (serialized !== undefined) return canonicalApprovalJson(JSON.parse(serialized));
  } catch {
    // Fall back to direct canonicalApprovalJson for values JSON.stringify cannot handle.
  }
  return canonicalApprovalJson(value);
}

async function importHmacKey(secret: string | Uint8Array): Promise<CryptoKey> {
  assertToolApprovalSecret(secret);
  const raw = typeof secret === 'string' ? encoder.encode(secret) : secret;
  const keyBytes = new Uint8Array(raw.byteLength);
  keyBytes.set(raw);
  return crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

async function inputDigest(input: unknown): Promise<string> {
  const encoded = input === undefined ? '' : canonicalApprovalJson(input);
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(encoded));
  return bytesToBase64Url(new Uint8Array(hash));
}

function v1Payload(
  approvalId: string,
  toolCallId: string,
  toolName: string,
  digest: string,
): Uint8Array {
  return encoder.encode(
    JSON.stringify(['ai-sdk-tool-approval-v1', approvalId, toolCallId, toolName, digest]),
  );
}

function legacyPayload(
  approvalId: string,
  toolCallId: string,
  toolName: string,
  digest: string,
): Uint8Array | undefined {
  if (approvalId.includes('\n') || toolCallId.includes('\n') || toolName.includes('\n')) {
    return undefined;
  }
  return encoder.encode(`${approvalId}\n${toolCallId}\n${toolName}\n${digest}`);
}

/** Sign one tool-approval request with WebCrypto HMAC-SHA256 (byte-compatible with AI SDK v1). */
export async function signToolApproval(input: {
  secret: string | Uint8Array;
  approvalId: string;
  toolCallId: string;
  toolName: string;
  toolInput: unknown;
}): Promise<string> {
  const [key, digest] = await Promise.all([
    importHmacKey(input.secret),
    inputDigest(input.toolInput),
  ]);
  const payload = v1Payload(input.approvalId, input.toolCallId, input.toolName, digest);
  const signature = await crypto.subtle.sign('HMAC', key, new Uint8Array(payload));
  return bytesToBase64Url(new Uint8Array(signature));
}

/** Verify one tool-approval signature via constant-time `crypto.subtle.verify` (v1 + legacy). */
export async function verifyToolApprovalSignature(input: {
  secret: string | Uint8Array;
  approvalId: string;
  toolCallId: string;
  toolName: string;
  toolInput: unknown;
  signature: string | undefined;
}): Promise<boolean> {
  if (!input.signature) return false;
  const sigBytes = base64UrlToBytes(input.signature);
  if (!sigBytes) return false;
  const [key, digest] = await Promise.all([
    importHmacKey(input.secret),
    inputDigest(input.toolInput),
  ]);
  const sigCopy = new Uint8Array(sigBytes.byteLength);
  sigCopy.set(sigBytes);
  const primary = v1Payload(input.approvalId, input.toolCallId, input.toolName, digest);
  if (await crypto.subtle.verify('HMAC', key, sigCopy, new Uint8Array(primary))) return true;
  const legacy = legacyPayload(input.approvalId, input.toolCallId, input.toolName, digest);
  if (!legacy) return false;
  return crypto.subtle.verify('HMAC', key, sigCopy, new Uint8Array(legacy));
}
