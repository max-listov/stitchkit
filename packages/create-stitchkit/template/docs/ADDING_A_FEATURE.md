# What is yours, and how to add to it

This project starts empty: one page with its name, and nothing to delete. This
document says what each part is for and builds the first page, table and form. Every
block of code below is a whole file or an exact change, and the project passes its
checks with them applied.

## What is what

| Where | Whose | What it is |
|---|---|---|
| `project.json` | yours | the name, the description and the roles of the application |
| `packages/shared/src/schemas`, `packages/shared/src/contracts` | yours | what a request and an answer look like; `system` is the first one |
| `packages/backend/src/features.ts` | yours | the list of features; empty at the start |
| `packages/backend/src/lib` | yours, beside the ground | what each feature does on the server, one file each |
| `packages/frontend/src/features`, `packages/frontend/src/app` | yours | screens and pages |
| `packages/frontend/messages` | yours | words in every language of the site |
| `packages/frontend/src/components/ui`, and `data-table` beside your features | yours to change or delete | buttons, fields, dialogs, charts, a table with sorting; most of them wait for a use |
| `packages/backend/src/lib/storage.ts` | the ground | opens and closes the database, if there is one; [`docs/DATABASE.md`](DATABASE.md) says which one this is |
| `packages/backend/src/lib/live.ts`, `packages/frontend/src/lib/live.ts` | the ground | the one socket that keeps a page current |
| `packages/config`, `scripts`, `e2e` | the ground | variables, addresses, how the roles start and how they are checked |

The ground works as it is. Change it when you need to, not in order to begin.

**The look:** the name and the description come from `project.json` (run
`bun run gen:declaration` after a change), colours and fonts from
`packages/frontend/src/app/globals.css`, the font itself from
`packages/frontend/src/app/[locale]/layout.tsx`, the picture beside the name from
`packages/frontend/src/components/brand-mark.tsx`. A language is added in
`packages/frontend/src/i18n/locales.ts` with its file in `packages/frontend/messages`.

**An example to look at** is a project of its own, so nothing of it is in yours:

```bash
bunx create-stitchkit example-app --example showcase
```

It has notes that every open tab sees at once, every component with its variants, and
a sample back office on invented data.

## The first page, table and form

A guestbook: a visitor writes a name and a message, and everybody who has the page
open sees it. Seven new files and a few changed ones, in the order in which they depend
on each other.

### 1. What is sent and what comes back

```ts packages/shared/src/schemas/guestbook.ts
import { z } from 'zod';

export const SignGuestbookSchema = z.object({
  name: z.string().trim().min(1, 'Write your name').max(80, 'At most 80 characters'),
  message: z
    .string()
    .trim()
    .min(1, 'Write a message')
    .max(500, 'At most 500 characters'),
});
export type SignGuestbook = z.infer<typeof SignGuestbookSchema>;

export const GuestbookEntrySchema = SignGuestbookSchema.extend({
  id: z.string(),
  createdAt: z.iso.datetime(),
});
export type GuestbookEntry = z.infer<typeof GuestbookEntrySchema>;

export const GuestbookSchema = z.object({
  items: z.array(GuestbookEntrySchema),
  total: z.number().int().nonnegative(),
});
export type Guestbook = z.infer<typeof GuestbookSchema>;
```

The form and the server check with the same schema, so a rule and its wording are
written once. Types come from it too (`z.infer`): never write one beside it.

A field that may stay empty is `z.string().trim().max(300).default('')`: an empty field
of a form is an empty text, not a missing one.

`GuestbookEntrySchema` is what everybody can read, and a field it does not name never leaves
the server. A phone number or an address belongs in the first schema and the table, not in
this one.

### 2. The operations

```ts packages/shared/src/contracts/guestbook.ts
import { createContractFactory } from 'stitchkit';
import { GuestbookSchema, SignGuestbookSchema } from '../schemas/guestbook';

const { defineContract } = createContractFactory<'public'>().configure({
  toolExposure: { default: ['HTTP'] },
});

export const guestbookContract = defineContract(
  { prefix: 'guestbook', scope: 'public' },
  {
    list: {
      method: 'GET',
      path: '/',
      desc: 'Read the newest guestbook entries',
      output: GuestbookSchema,
    },
    sign: {
      method: 'POST',
      path: '/',
      desc: 'Add an entry to the guestbook',
      effect: 'write',
      input: SignGuestbookSchema,
      output: GuestbookSchema,
    },
  },
);
```

```diff packages/shared/src/index.ts
@@ -1,2 +1,4 @@
+export * from './contracts/guestbook';
 export * from './contracts/system';
+export * from './schemas/guestbook';
 export * from './schemas/system';
```

`effect: 'write'` marks what changes something. To offer an operation to agents and
in the command line as well, give it `expose: ['HTTP', 'MCP', 'AGENT', 'CLI']`.

### 3. Where it is kept

This project has no database, so the entries live in the memory of the server and are
gone when it restarts. That is enough to build and try the rest. The two functions of this
file are all that the feature knows about storage: with a database only this file changes
([`docs/DATABASE.md`](DATABASE.md)).

```ts packages/backend/src/lib/guestbook-store.ts
import type { Guestbook, GuestbookEntry, SignGuestbook } from '@app/shared';

const SHOWN = 50;
const entries: GuestbookEntry[] = [];

export async function readGuestbook(): Promise<Guestbook> {
  return { items: entries.slice(0, SHOWN), total: entries.length };
}

export async function addEntry(entry: SignGuestbook): Promise<void> {
  entries.unshift({
    ...entry,
    id: Bun.randomUUIDv7(),
    createdAt: new Date().toISOString(),
  });
}
```

### 4. What the server does

```ts packages/backend/src/lib/guestbook.ts
import { guestbookContract } from '@app/shared';
import { implement } from 'stitchkit/server';
import type { Feature } from './feature';
import { addEntry, readGuestbook } from './guestbook-store';

export function openGuestbook(): Feature {
  const listeners = new Set<() => void>();
  return {
    service: implement(guestbookContract, {
      list: readGuestbook,
      sign: async ({ input }) => {
        await addEntry(input);
        for (const changed of listeners) changed();
        return readGuestbook();
      },
    }),
    reads: ['list'],
    watched: [
      {
        action: 'list',
        read: readGuestbook,
        onChange: (changed) => {
          listeners.add(changed);
          return () => listeners.delete(changed);
        },
      },
    ],
  };
}
```

`reads` names the operations that change nothing. `watched` names those that a page
may keep open: when `onChange` says so, the server reads once and sends the answer to
everybody who watches. Tell it after the change is stored, never before.

```diff packages/backend/src/features.ts
@@ -1,4 +1,5 @@
 import type { Feature, FeatureContext } from './lib/feature';
+import { openGuestbook } from './lib/guestbook';
 
 /**
  * The features of the product. Add one here, and it answers over HTTP, in OpenAPI,
@@ -8,5 +9,6 @@ import type { Feature, FeatureContext } from './lib/feature';
  */
 export async function openFeatures(_context: FeatureContext): Promise<Feature[]> {
   const features: Feature[] = [];
+  features.push(openGuestbook());
   return features;
 }
```

That one line serves the feature over HTTP, in OpenAPI and over the socket.

### 5. The form

```tsx packages/frontend/src/features/guestbook/sign-form.tsx
'use client';

import { type Guestbook, guestbookContract, SignGuestbookSchema } from '@app/shared';
import { createClient } from 'stitchkit';
import { Button, Field, Input, Textarea, useForm } from '@/components/ui';

const guestbookApi = createClient(guestbookContract, { baseUrl: '/api' });

export function SignForm({ onSigned }: { onSigned: (guestbook: Guestbook) => void }) {
  const form = useForm({
    // The schema the server checks with: one rule, one wording.
    schema: SignGuestbookSchema,
    send: async (input) => onSigned(await guestbookApi.sign(input)),
    failed: (error) => (error instanceof Error ? error.message : 'Try again'),
  });

  return (
    <form className='grid gap-4' {...form.props}>
      <Field label='Name' {...form.field('name')}>
        <Input autoComplete='name' {...form.control('name')} />
      </Field>
      <Field label='Message' {...form.field('message')}>
        <Textarea {...form.control('message')} />
      </Field>
      {form.failure ? (
        <p className='text-destructive text-sm' role='alert'>
          Not sent: {form.failure}
        </p>
      ) : null}
      <Button className='justify-self-start' variant='primary' {...form.submit}>
        {form.sending ? 'Sending…' : 'Sign'}
      </Button>
    </form>
  );
}
```

`useForm` checks with the schema, shows each error beside its field and puts the cursor in
the first wrong one, sends one request at a time and keeps what the visitor wrote until the
server has it. An error the server finds in a field is shown there too.

A form field is always text. For a number or a date let the schema convert it, and decide
what an empty field means, because an empty text counts as `0`:

```ts
quantity: z.coerce.number().int().min(1, 'At least one'), // refuses the 0 of an empty field
```

### 6. The list

```tsx packages/frontend/src/features/guestbook/guestbook.tsx
'use client';

import { type Guestbook, GuestbookSchema, guestbookContract } from '@app/shared';
import { useEffect, useState } from 'react';
import { type LiveProblem, subscribe, watchClient } from '@/lib/live';
import { SignForm } from './sign-form';

let client:
  | ReturnType<typeof watchClient<typeof guestbookContract.endpoints>>
  | undefined;

/** The entries, kept current by the server: another visitor's appears by itself. */
export function GuestbookPanel({ realtimeOrigin }: { realtimeOrigin?: string }) {
  const [guestbook, setGuestbook] = useState<Guestbook>();
  const [problem, setProblem] = useState<LiveProblem>();

  useEffect(() => {
    client ??= watchClient(guestbookContract, realtimeOrigin);
    return subscribe(client.list(), GuestbookSchema, setGuestbook, setProblem);
  }, [realtimeOrigin]);

  return (
    <div className='grid gap-8'>
      <SignForm onSigned={setGuestbook} />
      {problem ? <p className='text-destructive text-sm'>Not live: {problem}</p> : null}
      <ul className='grid gap-3'>
        {guestbook?.items.map((entry) => (
          <li className='rounded-lg border border-border p-4' key={entry.id}>
            <p className='font-medium'>{entry.name}</p>
            <p className='mt-1 whitespace-pre-wrap text-muted-foreground'>
              {entry.message}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}
```

### 7. The page

```tsx packages/frontend/src/app/[locale]/guestbook/page.tsx
import { apiPublicUrl } from '@app/config/addresses';
import type { Metadata } from 'next';
import { env } from '@/env';
import { GuestbookPanel } from '@/features/guestbook/guestbook';
import { localeParam } from '@/i18n/locale-param';
import { createPageMetadata } from '@/lib/seo/metadata';

// The address of the socket belongs to the place, so it is read per request.
export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: PageProps<'/[locale]/guestbook'>): Promise<Metadata> {
  return await createPageMetadata('guestbook', localeParam((await params).locale));
}

export default function Page() {
  return (
    <main className='mx-auto grid w-full max-w-2xl gap-8 px-5 py-12'>
      <h1 className='font-display text-4xl font-medium tracking-tight'>Guestbook</h1>
      <GuestbookPanel realtimeOrigin={apiPublicUrl(env)} />
    </main>
  );
}
```

```diff packages/frontend/src/lib/seo/pages.ts
@@ -7,6 +7,7 @@ export const SITE_NAME = appIdentity.name;
 /** Every page a search engine may list. A new page needs its name here and its words below. */
 export const SeoPageIdSchema = z.enum([
   'home', // the page at `/en`
+  'guestbook',
 ]);
 export type SeoPageId = z.infer<typeof SeoPageIdSchema>;
 
@@ -29,6 +30,13 @@ const seoPages: Record<SeoPageId, SeoPageDefinition> = {
       de: { title: SITE_NAME, description: appIdentity.description.de },
     },
   },
+  guestbook: {
+    path: '/guestbook',
+    copy: {
+      en: { title: 'Guestbook', description: 'Leave a few words for the next visitor.' },
+      de: { title: 'Gästebuch', description: 'Ein paar Worte für den nächsten Gast.' },
+    },
+  },
 };
 
 export const publicPageIds = SeoPageIdSchema.options;
```

The second change gives the page its title, its description, a card for social
networks and a line in the sitemap, in both languages. The words on the page itself are
in English here to keep the example short; how to translate them is under "When you need
more".

### 8. See it

```bash
bun run dev
```

Open `/en/guestbook` at the address it prints, in two tabs. Send the form empty, then
filled: the message appears in both. Ctrl-C stops the application; the commands of the
next step work with it running or stopped.

### 9. Record what the server now offers

```bash
bun run lint:fix
bun run surface:snapshot
bun run surface:ratchet
bun run check
bun run test
```

The two `surface` commands write down the operations of the application. From then on
a test fails when one changes. When you changed it on purpose, for example with a new field,
run the same two commands again.

## When you need more

- **A contact form with a list for you, and a page only you open** are ready:
  `bunx create-stitchkit add inquiries`, or `add owner` for the page alone. Each brings its
  own document.
- **A page without data** is step 7 alone, without `GuestbookPanel`.
- **A form that nobody else has to see at once** needs no `watched`.
- **Words in several languages** go to `packages/frontend/messages`; a component reads
  them with `useTranslations`, a page with `getTranslations`.
- **A variable of your own** goes to `packages/config/src/features.ts`. If it names a
  file that the server writes, name it in `featureFiles` as well: an acceptance run
  then writes to a file of its own.
- **An event that is not a read** (a call, a cursor) is a realtime contract of its own
  over `socket` from `openFeatures`. A project made with `--example repository` has one.
- **Who may do what** is decided in `packages/backend/src/lib/access.ts`, before a handler
  runs. Everything here is public: before you store what belongs to one person, give its
  contract another `scope` and write its rule there. `bunx create-stitchkit add owner` brings
  one owner with a password.
- **An AI task (text, speech synthesis, or transcription)** goes through `createAiGateway` from
  `stitchkit/ai` with an isolated provider leaf (`createOpenRouterAiProvider` from
  `stitchkit/ai/openrouter` or `fromAgentModelDriver` from `stitchkit/agent-runtime`) wired once in
  the backend composition root; domain services receive only a narrow task port (`forTextTask`,
  `forTtsTask`, `forSttTask`) and never import a provider leaf directly.
- **A test of your feature** is a file `*.test.ts` beside the code it checks;
  `bun run test` finds it. A scenario in a browser goes to `e2e/starter.spec.ts`
  (`bun run e2e`), a check on a running deployment to `scripts/runtime-smoke.ts`.

Before you hand the work over, run `bun run lint`, `bun run check`, `bun run test` and
`bun run build`.
