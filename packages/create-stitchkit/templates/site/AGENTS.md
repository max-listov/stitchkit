# Working on this site

React and Tailwind CSS, built by Vite into one HTML file for each page.

## Where things are

| To change | Open |
|---|---|
| texts of a language | `src/content/words/<language>.json` |
| what is offered, prices, photos | `src/content/offers.json`, pictures in `public/photos` |
| address, mail, phone, currency | `src/content/site.json` |
| the name of the site | `identity.name` in `project.json` |
| colours and font | `src/style.css` |
| what stands around every page | `src/layout.tsx` |
| a page | `src/pages` |
| title and description for search and messengers | `pages` in `src/content/words/<language>.json` |

Keep texts and prices out of the components: whoever changes the menu should not meet the layout.

## Add a page

1. Give it a title and a description in `pages`, in every file of `src/content/words`. Its other
   words go beside them.
2. Write the component in `src/pages`. It gets `language` and `words`.
3. Add its line to `src/pages.ts`. Its address, translations and place in the sitemap follow.
4. Link to it with `href={link('<page>')}`.

`bun run check` names every step that is missing.

## Add a language

1. Copy `src/content/words/en.json` to `<language>.json` and translate it.
2. Add it to `words` in `src/content/content.ts`. The first one there opens at `/`.
3. Add the language to `name` and `text` in `src/content/offers.json`.

The font has Latin, Cyrillic and Vietnamese letters. For another script choose one at
[Fontsource](https://fontsource.org) and change it at the top of `src/style.css`.

## Rules

- A page is made twice: while the site is built, and again in the browser. The date, a random
  number, `window` and the width of the screen belong in `useEffect` or in CSS.
- A photo has `width` and `height`, so nothing jumps while it loads, and `alt` when it says
  something the text does not.
- Generated files are in `dist`. Nothing there is edited.

## Check

```bash
bun run check   # types, and a word that a language misses
bun run lint    # `bun run lint:fix` repairs what it can
bun run test    # builds the site and reads it as a visitor without JavaScript
```

Then open it at the width of a phone and of a computer, in every language.
