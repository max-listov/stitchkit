import { z } from 'zod';
import type { DiagnosticJournalStartupScan } from './diagnostic-journal-contract';
import {
  type DiagnosticJournalAnomaly,
  type DiagnosticJournalRecoveryStatus,
  DiagnosticJournalRecoveryStatusSchema,
} from './diagnostic-journal-read-contract';
import { readDiagnosticJournal } from './diagnostic-journal-reader';
import { readDiagnosticJournalTails } from './diagnostic-journal-tail';

/** Archives are unpacked on other threads, so a few at once shorten a start with many of them. */
const FILES_AT_ONCE = 4;

interface RecoveryInspection {
  readonly paths: readonly string[];
  readonly maxLineBytes: number;
  readonly scan: DiagnosticJournalStartupScan;
  /**
   * A file that could not be read to its end. Its findings are dropped and it is not counted
   * as checked; the handler throws to refuse, or returns once the file is out of the way.
   */
  readonly onUnreadable?: (file: string, error: unknown) => Promise<void>;
}

function readFile(
  file: string,
  maxLineBytes: number,
  scan: DiagnosticJournalStartupScan,
) {
  return scan === 'full'
    ? readDiagnosticJournal({ paths: [file], maxLineBytes, eventSchema: z.json() })
    : readDiagnosticJournalTails([file], maxLineBytes);
}

/**
 * Disk evidence is the persistent source; only counters and two locations are retained.
 * `tails` checks the final line of every file, which is where a crash tears a
 * journal; `full` reads and validates every line of every file.
 */
export async function inspectDiagnosticJournalRecovery(
  inspection: RecoveryInspection,
): Promise<DiagnosticJournalRecoveryStatus> {
  let filesChecked = 0;
  let anomalies = 0;
  let skippedBytes = 0;
  let firstAnomaly: DiagnosticJournalAnomaly | undefined;
  let lastAnomaly: DiagnosticJournalAnomaly | undefined;
  const { paths } = inspection;
  for (let from = 0; from < paths.length; from += FILES_AT_ONCE) {
    const read = await Promise.all(
      paths
        .slice(from, from + FILES_AT_ONCE)
        .map((file) => inspectFile(file, inspection)),
    );
    // Results are taken in the order of the files, whichever was read first.
    for (const { file, found, failure } of read) {
      if (failure) {
        if (!inspection.onUnreadable) throw failure.error;
        await inspection.onUnreadable(file, failure.error);
        continue;
      }
      filesChecked += 1;
      anomalies += found.anomalies;
      skippedBytes += found.skippedBytes;
      firstAnomaly ??= found.first;
      lastAnomaly = found.last ?? lastAnomaly;
    }
  }
  return DiagnosticJournalRecoveryStatusSchema.parse({
    filesChecked,
    anomalies,
    skippedBytes,
    ...(firstAnomaly && { firstAnomaly }),
    ...(lastAnomaly && { lastAnomaly }),
  });
}

interface FileFindings {
  anomalies: number;
  skippedBytes: number;
  first?: DiagnosticJournalAnomaly;
  last?: DiagnosticJournalAnomaly;
}

/** What one file holds; its findings count only when it was read to its end. */
async function inspectFile(
  file: string,
  { maxLineBytes, scan }: RecoveryInspection,
): Promise<{ file: string; found: FileFindings; failure?: { readonly error: unknown } }> {
  const found: FileFindings = { anomalies: 0, skippedBytes: 0 };
  try {
    for await (const result of readFile(file, maxLineBytes, scan)) {
      if (result.type !== 'anomaly') continue;
      found.anomalies += 1;
      found.skippedBytes += result.anomaly.skippedBytes;
      found.first ??= result.anomaly;
      found.last = result.anomaly;
    }
    return { file, found };
  } catch (error) {
    return { file, found, failure: { error } };
  }
}
