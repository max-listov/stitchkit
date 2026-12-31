/** Reads a value as the type a person gave its field: without a loss, or not at all. */
import { DecimalInputSchema } from '../internal/decimal';
import type { Field } from './read-fields';
import { DateTextSchema, decimalText, type Value, type Words } from './values';
import { sameWord } from './words';

const CURRENCY = /^[A-Z]{3}$/;
const RECORD_ID = /^[a-z][a-z0-9]{7}$/;
/** `0.2`, `0.2 mm`, `0.07 USD`. */
const AMOUNT = /^(-?\d+(?:\.\d+)?)(?:\s+(\S.*))?$/u;

const wordings = (words: Words | undefined): string[] =>
  words === undefined
    ? []
    : typeof words === 'string'
      ? [words]
      : [words.en, ...Object.values(words)];

/** The value as a text; none for what is no word: files and other records. */
function asText(value: Value): string | undefined {
  switch (value.type) {
    case 'text':
    case 'date':
      return value.value;
    case 'choice':
      return wordings(value.text)[0] ?? value.value;
    case 'number':
      return [decimalText(value.value), value.unit].filter(Boolean).join(' ');
    case 'money': {
      const { amount, currency } = value.value;
      return `${amount} ${currency}${value.unit === undefined ? '' : ` / ${value.unit}`}`;
    }
    default:
      return undefined;
  }
}

/** The unit as the file writes it: any of its spellings is the first one, and one nobody said is that too. */
function unitOf(units: readonly string[], unit: string | undefined): { unit?: string } {
  const shown =
    unit === undefined || units.some((one) => sameWord(one, unit)) ? units[0] : unit;
  return { ...((shown ?? unit) !== undefined && { unit: shown ?? unit }) };
}

/** The word of the file that this is, by the word itself or by any of its wordings, with its tone. */
function chosen(
  value: Extract<Value, { type: 'choice' }>,
  field: Pick<Field, 'options'>,
): Value {
  const said = [value.value, ...wordings(value.text)];
  const option = field.options.find(({ word }) =>
    said.some((one) => sameWord(one, word)),
  );
  if (option === undefined) return value;
  // The words and the tone of the file stand in place of those of the program.
  const { tone: _, text: __, ...rest } = value;
  return { ...rest, value: option.word, ...(option.tone && { tone: option.tone }) };
}

/**
 * A value read by its field, or `undefined` when it cannot be without a loss: it is then shown as what
 * it is and stays out of a sum. Nothing is converted: another unit stays its own. A field of a type that
 * is not known here leaves every value as it is. What else lies beside a value stays there.
 */
export function readAs(
  value: Value,
  field: Pick<Field, 'type' | 'units' | 'options'>,
): Value | undefined {
  const { type, units } = field;
  if (type === undefined) return value;
  if (value.type === type) {
    if (value.type === 'choice') return chosen(value, field);
    return value.type === 'number' || value.type === 'money'
      ? { ...value, ...unitOf(units, value.unit) }
      : value;
  }
  const text = asText(value);
  if (text === undefined) return undefined;
  const { type: _, value: __, ...beside } = value;
  // A unit, a tone and a brand are of the type the value had; a unit is in the text by now.
  const {
    unit: ___,
    tone,
    brand,
    cut,
    ...rest
  } = {
    unit: undefined,
    tone: undefined,
    brand: undefined,
    cut: undefined,
    ...beside,
  };
  if (type === 'text') return { ...rest, type, value: text };
  // Money, a day and what was cut are no other type; a text, a choice and a number may be.
  if (value.type === 'money' || value.type === 'date' || cut) return undefined;
  switch (type) {
    case 'choice':
      return chosen({ ...rest, ...(tone && { tone }), type, value: text }, field);
    case 'date':
      return DateTextSchema.safeParse(text).success
        ? { ...rest, type, value: text }
        : undefined;
    case 'relation':
      return RECORD_ID.test(text) ? { ...rest, type, value: [text] } : undefined;
    case 'number':
    case 'money': {
      const [, digits, unit] = AMOUNT.exec(text.trim()) ?? [];
      const amount = DecimalInputSchema.safeParse(digits).data;
      if (amount === undefined) return undefined;
      if (type === 'money')
        return unit !== undefined && CURRENCY.test(unit)
          ? {
              ...rest,
              type,
              value: { amount, currency: unit },
              ...unitOf(units, undefined),
            }
          : undefined;
      const number = Number(amount);
      // More digits than a number holds would be lost.
      return decimalText(number) === amount
        ? { ...rest, type, value: number, ...unitOf(units, unit) }
        : undefined;
    }
    default:
      return undefined;
  }
}
