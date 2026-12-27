/** What is left of the signature of Bun in a program for an Intel Mac, and how it goes. */
import { type FileHandle, open } from 'node:fs/promises';
import { BunProgramError } from '../bun-program-error';

const MACH_O_64 = 0xfeedfacf;
const CPU_X86_64 = 0x01000007;
const LC_SEGMENT_64 = 0x19;
const LC_CODE_SIGNATURE = 0x1d;
const HEADER_BYTES = 32;
const PAGE_BYTES = 0x1000n;

/** Where the fields stand: `mach_header_64`, `segment_command_64`, `linkedit_data_command`. */
const COMMAND_COUNT_AT = 16;
const COMMAND_BYTES_AT = 20;
const SEGMENT_NAME_AT = 8;
const SEGMENT_MEMORY_BYTES_AT = 32;
const SEGMENT_FILE_OFFSET_AT = 40;
const SEGMENT_FILE_BYTES_AT = 48;

function unreadable(path: string, why: string): BunProgramError {
  return new BunProgramError(
    'COMPILE_FAILED',
    `buildBunProgram: the signature of Bun stays in ${path}: ${why}`,
  );
}

async function readHead(file: FileHandle, path: string): Promise<Buffer> {
  const header = Buffer.alloc(HEADER_BYTES);
  await file.read(header, 0, HEADER_BYTES, 0);
  if (header.readUInt32LE(0) !== MACH_O_64 || header.readUInt32LE(4) !== CPU_X86_64)
    throw unreadable(path, 'it is no program for an Intel Mac');
  const head = Buffer.alloc(HEADER_BYTES + header.readUInt32LE(COMMAND_BYTES_AT));
  await file.read(head, 0, head.length, 0);
  return head;
}

/**
 * Bun for Intel carries the signature of its authors, with the hardened runtime. Compiling writes the
 * program into it and leaves that signature, which then belongs to another file. Intel runs a program
 * without a signature, so it goes. Bun signs a program for Apple silicon again by itself.
 */
export async function removeSignatureOfBun(path: string): Promise<void> {
  const file = await open(path, 'r+');
  try {
    const head = await readHead(file, path);
    const count = head.readUInt32LE(COMMAND_COUNT_AT);
    let linkedit: number | undefined;
    let signature: number | undefined;
    let at = HEADER_BYTES;
    for (let index = 0; index < count; index += 1) {
      const command = head.readUInt32LE(at);
      const name = head.toString(
        'latin1',
        at + SEGMENT_NAME_AT,
        at + SEGMENT_NAME_AT + 16,
      );
      if (command === LC_SEGMENT_64 && name.startsWith('__LINKEDIT\0')) linkedit = at;
      if (command === LC_CODE_SIGNATURE) signature = at;
      at += head.readUInt32LE(at + 4);
    }
    if (signature === undefined) return;
    const commandBytes = head.readUInt32LE(signature + 4);
    const start = head.readUInt32LE(signature + 8);
    const end = start + head.readUInt32LE(signature + 12);
    const { size } = await file.stat();
    // Anywhere else something stands behind it, which cutting would break.
    if (linkedit === undefined || signature + commandBytes !== at || end !== size)
      throw unreadable(path, 'it is not the last part of the file');

    const left = BigInt(start) - head.readBigUInt64LE(linkedit + SEGMENT_FILE_OFFSET_AT);
    head.writeBigUInt64LE(left, linkedit + SEGMENT_FILE_BYTES_AT);
    head.writeBigUInt64LE(
      ((left + PAGE_BYTES - 1n) / PAGE_BYTES) * PAGE_BYTES,
      linkedit + SEGMENT_MEMORY_BYTES_AT,
    );
    head.fill(0, signature, at);
    head.writeUInt32LE(count - 1, COMMAND_COUNT_AT);
    head.writeUInt32LE(head.length - HEADER_BYTES - commandBytes, COMMAND_BYTES_AT);
    await file.write(head, 0, head.length, 0);
    await file.truncate(start);
  } finally {
    await file.close();
  }
}
