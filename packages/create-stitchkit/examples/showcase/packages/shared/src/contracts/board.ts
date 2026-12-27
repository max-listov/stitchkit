import { createContractFactory } from 'stitchkit';
import { BoardSchema, PostNoteSchema } from '../schemas/board';

const { defineContract } = createContractFactory<'public'>().configure({
  toolExposure: { default: ['HTTP'] },
});

/**
 * The board: read it, add to it.
 *
 * Two operations, and the interesting one is `list` — it is a **watched read**.
 * Nothing about that shows up here, which is the point: a watched read is an
 * ordinary `GET` that the server happens to re-run when something it depends on
 * changes. The contract stays the contract, and one caller can fetch it once
 * while another watches it.
 */
export const boardContract = defineContract(
  { prefix: 'board', scope: 'public' },
  {
    list: {
      method: 'GET',
      path: '/',
      desc: 'Read the board',
      output: BoardSchema,
    },
    post: {
      method: 'POST',
      path: '/',
      desc: 'Add a note to the board',
      effect: 'write',
      input: PostNoteSchema,
      output: BoardSchema,
    },
  },
);
