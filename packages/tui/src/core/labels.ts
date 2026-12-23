import { type TerminalFormMessages, terminalFormMessages } from './form';

/**
 * Every word the kit's widgets draw. A product passes its own language once,
 * through `TerminalLabelsProvider`, and no widget carries a hard-coded string.
 * The kit ships English; the words of another language belong to the product.
 */
export interface TerminalLabels {
  form: TerminalFormMessages;
  rows: (shown: number, total: number) => string;
  filter: string;
  nothingFound: string;
  moreAbove: (count: number) => string;
  moreBelow: (count: number) => string;
  loading: string;
  empty: string;
  error: string;
  retry: string;
  yes: string;
  no: string;
  back: string;
  open: string;
  move: string;
  page: string;
  search: string;
  /** The key hint for type-to-search lists. */
  typing: string;
  submit: string;
  next: string;
  change: string;
  sort: string;
  invert: string;
  expand: string;
  collapse: string;
  tabs: string;
  pick: string;
  help: string;
  quit: string;
  top: string;
  bottom: string;
  required: string;
  /** What a form with no fields shows: Enter still submits it. */
  noFields: string;
  /** The heading `runTerminalApp` draws above an error that escaped the screens. */
  crashed: string;
  scroll: (percent: number) => string;
}

export const terminalLabelsEn: TerminalLabels = Object.freeze<TerminalLabels>({
  form: terminalFormMessages,
  rows: (shown, total) =>
    shown === total
      ? `${total} ${total === 1 ? 'row' : 'rows'}`
      : `${shown} of ${total} rows`,
  filter: 'filter',
  nothingFound: 'Nothing found',
  moreAbove: (count) => `↑ ${count} more`,
  moreBelow: (count) => `↓ ${count} more`,
  loading: 'Loading',
  empty: 'Nothing here yet',
  error: 'Failed',
  retry: 'retry',
  yes: 'Yes',
  no: 'No',
  back: 'back',
  open: 'open',
  move: 'move',
  page: 'page',
  search: 'search',
  typing: 'type',
  submit: 'submit',
  next: 'next field',
  change: 'change',
  sort: 'sort',
  invert: 'invert',
  expand: 'expand',
  collapse: 'collapse',
  tabs: 'views',
  pick: 'pick',
  help: 'help',
  quit: 'quit',
  top: 'top',
  bottom: 'bottom',
  required: 'required',
  noFields: 'No parameters · Enter to run',
  crashed: 'The application stopped on an error',
  scroll: (percent) => `${percent}%`,
});
