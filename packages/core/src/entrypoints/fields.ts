/**
 * `stitchkit/fields` — values with a type, and the fields a person describes for them. A program says a
 * value with its type, a file says which fields there are and how to read them, and neither needs to know
 * what a field is about. Loads in a browser too; brings `zod`. → ADR 0442.
 */
export { FILE_LOOKS, type FileLook, fileLook } from '../fields/file-look';
export {
  FIELD_PROBLEM_CODES,
  type FieldProblem,
  type FieldProblemCode,
} from '../fields/problems';
export { readAs } from '../fields/read-as';
export {
  type Field,
  type FieldOption,
  type FieldsHeader,
  type FieldView,
  readFields,
} from '../fields/read-fields';
export {
  addDecimal,
  type FileAt,
  readValue,
  TONES,
  type Tone,
  VALUE_TYPES,
  type Value,
  ValueSchema,
  type ValueType,
  type Words,
} from '../fields/values';
export { sameWord, wordKey } from '../fields/words';
