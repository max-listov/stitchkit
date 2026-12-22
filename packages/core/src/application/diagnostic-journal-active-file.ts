import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';

/** The file a journal appends to, closed and opened again around every change of its name. */
export class ActiveJournalFile {
  #handle: FileHandle | undefined;
  /** Its size: what was there when it was opened and what was written since. */
  bytes = 0;

  constructor(
    private readonly path: string,
    private readonly mode: number,
  ) {}

  get isOpen(): boolean {
    return this.#handle !== undefined;
  }

  async open(): Promise<void> {
    const handle = await open(
      this.path,
      constants.O_APPEND | constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
      this.mode,
    );
    const info = await handle.stat();
    if (!info.isFile()) {
      await handle.close();
      throw new Error('Diagnostic journal path must be a regular file');
    }
    this.#handle = handle;
    this.bytes = info.size;
  }

  async close(): Promise<void> {
    const handle = this.#handle;
    this.#handle = undefined;
    await handle?.close();
  }

  async append(bytes: Uint8Array): Promise<void> {
    if (!this.#handle) throw new Error('Diagnostic journal file is closed');
    await this.#handle.writeFile(bytes);
    this.bytes += bytes.byteLength;
  }

  /** The last line has no line feed: a process died while it wrote. */
  async isTorn(): Promise<boolean> {
    if (this.bytes === 0) return false;
    const tail = new Uint8Array(1);
    const read = await this.#handle?.read(tail, 0, 1, this.bytes - 1);
    return read?.bytesRead === 1 && tail[0] !== 10;
  }
}
