'use client';

import { type Board, BoardSchema, boardContract } from '@app/shared';
import { createClient } from 'stitchkit';
import { type LiveProblem, subscribe, watchClient } from '@/lib/live';

/** The typed HTTP client, for the one operation that writes. */
export const boardApi = createClient(boardContract, { baseUrl: '/api' });

let client: ReturnType<typeof watchClient<typeof boardContract.endpoints>> | undefined;

export function watchBoard(
  onValue: (board: Board) => void,
  onProblem: (problem: LiveProblem) => void,
  realtimeOrigin?: string,
): () => void {
  client ??= watchClient(boardContract, realtimeOrigin);
  return subscribe(client.list(), BoardSchema, onValue, onProblem);
}
