# Inquiries of the visitors

`/en/contact` has the form. `/en/owner` shows what came, after the sign-in
([`docs/OWNER.md`](OWNER.md)). Link to the form from your pages: `<Link href='/contact'>`.
Or put `<InquiryForm />` on any page.

## Tell the owner about a new one

Set `NOTIFY_URL` in `.env`, or in the environment of the server, and start the application
again.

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

The inquiry is stored first, so nothing is lost. The application tries again after a second,
two, four, and in the end every quarter of an hour. The owner sees the state and the reason
beside the inquiry. After a restart it goes on with everything that was not sent.

Inquiries that came while `NOTIFY_URL` was not set are never sent later.

## Change it

| What | Where |
|---|---|
| the fields | `packages/shared/src/schemas/inquiries.ts`, then the table and the form |
| the text of the message | `noticeText` in `packages/backend/src/lib/receivers.ts` |
| the words on the page | `Inquiries` in `packages/frontend/messages` |
| how many one visitor may send | `packages/backend/src/lib/inquiries.ts` |

One API process sends the messages. Two of them on one database would tell the owner twice.
