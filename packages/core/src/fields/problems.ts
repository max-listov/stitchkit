/** What is wrong with the fields a person described. A code and its words; the text is the reader's. */

/** Wrong in every version. */
const ERRORS = [
  'name-missing',
  'type-missing',
  'options-missing',
  'options-not-list',
  'option-repeated',
  /** The word is a key or a name of another field, `other`. */
  'word-taken',
  /** `view` names a field that is not described. */
  'field-unknown',
  /** The field is of a type that this place cannot use; `known` are those it can. */
  'type-unfit',
  /** A price for each of something is not added up. */
  'sum-per-unit',
  /** `expected` is what stands there. */
  'wrong-form',
] as const;

/** Unknown to this version: a newer one may know it. */
const WARNINGS = [
  'type-unknown',
  'key-unknown',
  'tone-unknown',
  'place-unknown',
] as const;

/** Every code a problem can have. */
export const FIELD_PROBLEM_CODES = [...ERRORS, ...WARNINGS] as const;
/** What is wrong, in one word. */
export type FieldProblemCode = (typeof FIELD_PROBLEM_CODES)[number];

/** One mistake in a header: what is wrong and where. */
export interface FieldProblem {
  level: 'error' | 'warning';
  code: FieldProblemCode;
  /** From the header: `['fields', 3, 'type']`. For what is missing it leads to what it is missing in. */
  path: (string | number)[];
  args: {
    /** The field, when it has a name. */
    name?: string;
    /** What is written there. */
    word?: string;
    /** The place of `view`. */
    place?: string;
    expected?: 'list' | 'map' | 'text' | 'flag' | 'one' | 'two';
    /** What could stand there. */
    known?: string[];
    /** The one of them that was meant, as far as can be told. */
    near?: string;
    /** The field that has the word already. */
    other?: string;
  };
}

export function levelOf(code: FieldProblemCode): FieldProblem['level'] {
  return WARNINGS.some((warning) => warning === code) ? 'warning' : 'error';
}
