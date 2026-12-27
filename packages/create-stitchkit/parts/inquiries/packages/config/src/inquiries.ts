import { secret } from 'stitchkit/env';
import { z } from 'zod';

const RECEIVERS = ['telegram:', 'smtp:', 'smtps:', 'http:', 'https:'];

/** The variables of the inquiries. They join the common ones in `variables.ts`. */
export const inquiryVariables = {
  /**
   * Who is told about a new inquiry: a Telegram chat, a mailbox or an address of yours.
   * `docs/INQUIRIES.md` shows the three forms. Unset, inquiries are kept and nobody is told.
   * Secret, because the address carries the token or the password.
   */
  NOTIFY_URL: secret(
    z
      .string()
      .refine(
        (value) => URL.canParse(value) && RECEIVERS.includes(new URL(value).protocol),
        'must start with telegram://, smtps://, smtp:// or https://',
      ),
  ).optional(),
};
