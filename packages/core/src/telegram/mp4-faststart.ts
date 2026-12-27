/**
 * Streaming ISO BMFF top-level box scanner checking whether an MP4 has `moov`
 * placed before `mdat` (`faststart`), without loading the file into memory.
 */

import { open } from 'node:fs/promises';
import { TelegramMediaError } from './media-command';

/**
 * Inspect top-level ISO BMFF boxes in `filePath` and return `true` when `moov`
 * appears before `mdat` (faststart / progressive streaming), `false` when `moov`
 * appears after `mdat`, or throw `TelegramMediaError('invalid-mp4')` when no
 * readable `moov` atom exists.
 */
export async function hasMp4Faststart(filePath: string): Promise<boolean> {
  const file = await open(filePath, 'r');
  try {
    const { size } = await file.stat();
    const header = Buffer.alloc(16);
    let offset = 0;
    let mediaSeen = false;
    while (offset + 8 <= size) {
      const { bytesRead } = await file.read(header, 0, 16, offset);
      if (bytesRead < 8) break;
      const shortSize = header.readUInt32BE(0);
      const extended = shortSize === 1;
      if (extended && bytesRead < 16) break;
      const length = extended
        ? Number(header.readBigUInt64BE(8))
        : shortSize === 0
          ? size - offset
          : shortSize;
      if (
        !Number.isSafeInteger(length) ||
        length < (extended ? 16 : 8) ||
        offset + length > size
      ) {
        break;
      }
      const type = header.toString('ascii', 4, 8);
      if (type === 'moov') return !mediaSeen;
      if (type === 'mdat') mediaSeen = true;
      offset += length;
    }
    throw new TelegramMediaError('invalid-mp4', {
      message: 'Telegram media file has no readable MP4 moov metadata atom',
    });
  } finally {
    await file.close();
  }
}
