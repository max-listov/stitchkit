# Inquiries of the visitors

The form is on the first page: `<InquiryForm words={words.form} />`. It can stand on any page.
What came is read on the server:

```bash
bun run inquiries      # the newest 50
bun run inquiries 50   # the next ones
```

## Tell the owner about a new one

Set `NOTIFY_URL` in `.env`, or in the environment of the server, and start the site again.

| Where | `NOTIFY_URL` |
|---|---|
| Telegram | `telegram://<bot token>@<chat>` |
| mail | `smtps://<user>:<password>@<server>?from=<address>&to=<address>` |
| your own address | `https://<address>`: a `POST` with the inquiry as JSON |

**Telegram:** ask `@BotFather` for a bot and its token, then write anything to the bot. Open
`https://api.telegram.org/bot<token>/getUpdates` and take the number at `chat.id`. A channel is
named without `@`, and the bot must be its administrator.

**Mail:** write `@` inside a user name as `%40`. A server on port 587 is
`smtp://<user>:<password>@<server>:587`; the password travels encrypted there too.

**Your own address:** the header `idempotency-key` is the `id` of the inquiry. The same one may
come twice, when your answer was lost.

## What happens when the message does not go out

The inquiry is stored first, so nothing is lost. The server tries again after a second, two,
four, and in the end every quarter of an hour. `bun run inquiries` shows `NOT SENT` and the reason.
After a restart it goes on with everything that was not sent.

Inquiries that came while `NOTIFY_URL` was not set are never sent later.

## When the form does not work

The visitor sees that the message was not sent and keeps the words. The mail address and the phone
stand beside the form for that case, so leave them there. The same happens when `dist` alone lies
on a file hosting: the pages open, and the form points to the mail.

## Change it

| What | Where |
|---|---|
| the fields | `src/inquiries/schema.ts`, then `server/inquiries-tables.ts`, `server/inquiries-store.ts` and the form |
| the look of the form | `src/inquiries/inquiry-form.tsx`, its fields and button `src/ui/controls.tsx` |
| its words | `form` in `src/content/words` |
| the text of the message | `noticeText` in `server/receivers.ts` |
| how many one visitor may send | `server/inquiries.ts` |

One process sends the messages. Two of them on one database would tell the owner twice.
