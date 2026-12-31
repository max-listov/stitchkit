---
title: Fields and values
description: Values with a type, the fields a person describes for them at the top of a file, and how one is read by the other without a loss.
type: guide
status: active
created: 2026-12-31
updated: 2026-12-31
---

# Fields and values

A program says a value with its type. A person says in a file which fields there are and what they are called. `stitchkit/fields` has the types and reads both. What a field is about, a price or a tolerance, is a word of whoever wrote it, and nothing here knows it.

The module loads in a browser, reads no files and parses no YAML.

## The types of a value

```ts
import { readValue, type Value, ValueSchema } from 'stitchkit/fields'

const tolerance: Value = { type: 'number', name: { en: 'Tolerance' }, value: 0.2, unit: 'mm' }
```

| Type | `value` | Beside it |
|---|---|---|
| `text` | `"PETG"`; an address is a text too | `brand`, `cut` |
| `number` | `0.2` | `unit` |
| `money` | `{ "amount": "0.0675", "currency": "USD" }` | `unit`: what the price is for each of |
| `date` | `"2026-12-31"` or `"2026-12-31T16:10:00+04:00"` | |
| `choice` | `"yes"` | `tone` |
| `file` | `[{ "path": "/work/out.stl" }]`, always a list | |
| `relation` | `["q7b2t5ex"]`, ids of other records, always a list | |

- Any value can have a `name` for a person, `from: true` when the work was made of it, and `text`, which is the same value in words.
- What is not known is not written. There is no `null` and no empty text, and `0` is a zero.
- `amount` is a decimal in its one spelling: `1.4` and not `1.40`. `addDecimal('0.1', '0.2')` is `0.3`.
- `tone` is `ready`, `works`, `asks`, `danger`, `quiet` or `out`. It is a sign and a colour, and nothing behaves by it.
- `place` of a file is a place inside it, as the end of an address: `t=42`, `page=8`.

`ValueSchema` is for what you write yourself and refuses every mistake. `readValue(told)` is for what another program told. It leaves out what does not hold and keeps the rest, and gives `undefined` for a value that says nothing. A type it does not know becomes a text of its `text`, so give a `text` to a value whose type is new.

Keep what was told as it is, and call `readValue` when you read it. A newer version may then understand more of it.

## The fields a person describes

```yaml
fields:
  - name: Material
    type: text
  - name: Tolerance
    type: number
    unit: [mm, millimetre]
  - name: Verdict
    type: choice
    options: { yes: ready, no: out }
  - name: List price
    type: money
    key: price
view:
  card: [Material, List price]
  sum: List price
  group: Material
```

| Key of a field | What it says |
|---|---|
| `name`, `type` | what it is called, and one of the seven types; both are needed |
| `key` | what the values lie under, when that is not the name; one or several |
| `unit` | the unit when a value has none; several are spellings of one, and the first is shown |
| `options` | the words of a `choice`, each with a tone or without |
| `from` | the work was made of it |

`view` says what is shown where: `card`, `sum` (numbers and money), `group` (anything but files), `order` (one date or number) and `steps` (one or two choices).

```ts
import { readFields } from 'stitchkit/fields'
import { parse } from 'yaml'

const { fields, view, problems } = readFields(parse(header, { schema: 'failsafe' }))
```

Parse the header so that every word stays a text, as the `failsafe` schema does. Otherwise `yes` becomes `true` and `012` becomes `12`. A map may also be a `Map` (`mapAsMap` of that parser): it keeps the order of `options` whose words are numbers, which an object does not.

Every mistake is told at once, and what is right beside it is still read. A problem has a `level`, a `code`, the `path` from the header, such as `['fields', 3, 'type']`, and `args` for your own sentence. `args.near` is the word that was meant. An `error` is wrong in every version. A `warning` is a word this version does not know, and a newer one may. `FIELD_PROBLEM_CODES` lists the codes.

A key is stronger than a name: when one field has the key `cost` and another is called `cost`, the values under `cost` belong to the first.

## Read a value by its field

```ts
import { readAs } from 'stitchkit/fields'

readAs({ type: 'text', value: '0.2 mm' }, tolerance) // { type: 'number', value: 0.2, unit: 'mm' }
readAs({ type: 'text', value: 'about 0.2' }, tolerance) // undefined
```

`undefined` means that the value cannot be read as this type without a loss. Show it as what it is and leave it out of a sum. Nothing is converted: `cm` stays `cm` in a field of `mm`, and a number becomes money only when its unit is a currency.

## Words and files

- `sameWord(a, b)` says whether two words are one: case and spaces do not matter. `wordKey(word)` is the same rule as a key for a `Map`.
- `fileLook(file)` is `picture`, `film`, `sound`, `pages`, `text` or `other`, by the media type and then by the name. `FILE_LOOKS` is the list behind it.

A command tells its values with [`made`](./cli.md#say-what-was-made-and-of-what).
