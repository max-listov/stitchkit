# StitchKit Site

Ready pages in several languages: plain React, built into files that any web server gives out.
A search engine, a messenger and a browser without JavaScript read the same text.

```bash
bun run dev      # opens at the address it prints; an edit is on the page at once
bun run build    # the finished site is in `dist`
bun run preview  # looks at the finished site before it goes out
```

[`AGENTS.md`](AGENTS.md) says where everything is: texts, prices, photos, the look, and how to add
a page or a language. It is for a person as much as for an agent.

## Before the site goes out

1. Write its address in `src/content/site.json`. The build reminds you while it is `example.com`.
2. Say in `privacy`, in every file of `src/content/words`, what happens to the data of a visitor.
3. Replace `public/card.png`, the picture of a link in a messenger, 1200 × 630.
4. Run `bun run check && bun run lint && bun run test && bun run build`.

## Publish

Copy `dist` to any file hosting. An unknown address has to show `404.html`; most hostings do it by
themselves. In nginx:

```nginx
root /var/www/my-site;
error_page 404 /404.html;
location /assets/ { add_header Cache-Control "public, max-age=31536000, immutable"; }
```

## A form

`bunx create-stitchkit add inquiries` adds a contact form, keeps what it receives in one file and
tells you by Telegram, mail or at an address of yours. The site then runs as one process of its
own instead of plain files.
