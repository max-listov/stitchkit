'use client';

import type { Board } from '@app/shared';
import { useEffect, useRef, useState } from 'react';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Spinner,
} from '@/components/ui';
import type { LiveProblem } from '@/lib/live';
import { boardApi, watchBoard } from './board-live';

/**
 * The board, live.
 *
 * The demonstration is the second tab: open one, post from the other, and the
 * note appears without this component asking for it. Nothing here polls, and
 * nothing here refetches after a write — the server re-reads once, for everyone
 * watching, and pushes the answer.
 */
export function BoardPanel({ realtimeOrigin }: { realtimeOrigin?: string }) {
  const [board, setBoard] = useState<Board>();
  const [problem, setProblem] = useState<LiveProblem>();
  const [draft, setDraft] = useState('');
  const [posting, setPosting] = useState(false);
  const draftInput = useRef<HTMLInputElement>(null);

  // Text typed before hydration is in the input but not in state, which would
  // leave Post disabled over a filled field. Take it once, on mount.
  useEffect(() => {
    const typed = draftInput.current?.value;
    if (typed) setDraft(typed);
  }, []);

  useEffect(() => {
    return watchBoard(setBoard, setProblem, realtimeOrigin);
  }, [realtimeOrigin]);

  async function post(event: React.FormEvent) {
    event.preventDefault();
    const body = draft.trim();
    if (!body || posting) return;
    setPosting(true);
    try {
      // The write returns the board too, so this tab does not wait for its own
      // announcement to come back around. Every other tab learns from the push.
      setBoard(await boardApi.post({ body }));
      setDraft('');
    } finally {
      setPosting(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Board</CardTitle>
      </CardHeader>
      <CardContent className='space-y-4'>
        <form className='flex gap-2' onSubmit={post}>
          <Input
            aria-label='Note'
            maxLength={140}
            onChange={(event) => setDraft(event.target.value)}
            placeholder='Say something, then open a second tab'
            ref={draftInput}
            value={draft}
          />
          <Button disabled={posting || draft.trim().length === 0} type='submit'>
            Post
          </Button>
        </form>

        <BoardStatus board={board} problem={problem} />

        <ul className='space-y-2'>
          {board?.items.map((note) => (
            <li className='rounded-md border px-3 py-2 text-sm' key={note.id}>
              {note.body}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

/** Three states, not two: a board that has not arrived yet is early, not broken. */
function BoardStatus({ board, problem }: { board?: Board; problem: LiveProblem }) {
  if (problem) return <p className='text-destructive text-sm'>Not live: {problem}</p>;
  if (!board) {
    return (
      <p className='flex items-center gap-2 text-muted-foreground text-sm'>
        <Spinner /> Waiting for the first read…
      </p>
    );
  }
  return (
    <p className='text-muted-foreground text-sm'>
      {board.total} {board.total === 1 ? 'note' : 'notes'}, live
    </p>
  );
}
