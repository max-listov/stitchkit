---
title: "ADR 0402 — A site of a few pages is ready files"
description: "The site template is plain React on Vite, rendered into files at build. A form adds one Bun process, and only then StitchKit."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0402 — A site of a few pages is ready files

**Relations:** Serves **I5**. Extends [ADR 0401](0401-a-ready-part-is-code-a-project-owns.md): a part can belong to more than one template.

## Context

The application template carries two roles, a socket and a contract. A business card with prices and an address needs none of them: it needs text that a search engine reads, a file hosting and a form that may be absent. Its author often hands it to a developer who has never seen this repository.

Three ways to build such pages were measured on one Linux machine, with the same page, React and Tailwind:

| | Next 16.5.3, static export | Vite 8.4.6 | Bun bundler |
|---|---|---|---|
| Dependencies on disk | 424 MB | 100 MB | 85 MB |
| First start to the page | 4.5 s | 0.7 s | 0.5 s |
| An edit on the screen | not measured | 79 ms | 27 ms |
| Build | 3.5 s | 0.8 s | 0.3 s |
| JavaScript, compressed | 75 KB | 68 KB | 66 KB |

All three put the text into the HTML.

## Decision

- **Vite builds the site.** It is an order of magnitude lighter than Next here, and any React developer and editor knows it. The Bun bundler is faster still, but its Tailwind plugin is at 0.1 and few people know the setup.
- **A page is a file with its text in it.** One plugin of the project, `scripts/ready-pages.ts`, renders every page at build and for each request in development, by the same code. The browser then attaches to that HTML.
- **There is no StitchKit in it.** Without a server there is no contract to share.
- **A form makes it one process.** `inquiries` adds a Bun server on StitchKit that answers `/api` and gives out `dist`. The page still works from a file hosting: the form then says that the message was not sent, keeps the words and shows the mail address.
- **One source for what both templates have.** The form, its schema, the store and the delivery of messages are copied from the part of the application when they are added, not kept twice.

The application template stays on Next. Its pages are rendered per request behind a sign-in, and this measurement says nothing about that.

Rejected:

- A mode of the application template without its server. Every file of it assumes two roles.
- A form service of a third party by default. The words of a visitor would leave the site, and the template would need an account.

## Proof

`scripts/starter-site.ts` runs as the variant `site` of the starter lane: from the command to the open page within a minute, a hosting that only gives out files, a page without JavaScript, then the form over its server and without it, in Chromium and WebKit, as a desktop and as a phone. The tests of the template read the built files: every word of the content, addresses, the sitemap and links.

## Consequences

- A change in the shared half of `inquiries` changes both templates, and the lanes of both check it.
- A site that needs a list of inquiries in the browser, users or live data has outgrown this template: start the application one.
