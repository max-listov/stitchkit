/** Swift source for the declared types: `Codable`, `Hashable`, `Sendable` and open to a newer server. */
import { CASE_TAKEN, docComment, quoted, swiftNames, swiftString } from './names';
import type {
  DeclaredShape,
  Literal,
  SwiftField,
  SwiftShape,
  SwiftVariant,
  VariantTest,
} from './schema';
import type { SwiftType, SwiftTypes } from './types';

/** Whether the initializer writes the value itself instead of asking for it. */
function isFixed(field: SwiftField) {
  if (!field.required) return false;
  if (field.shape.kind === 'null') return true;
  return (
    field.shape.kind === 'literal' &&
    (field.shape.type !== 'Bool' || field.shape.tag === true)
  );
}

export function swiftLiteral(value: Literal | null) {
  if (value === null) return '.null';
  return typeof value === 'string' ? swiftString(value) : String(value);
}

function fixedValue(shape: SwiftShape) {
  return swiftLiteral(shape.kind === 'literal' ? shape.value : null);
}

function literalNote(field: SwiftField, indent: string) {
  return field.shape.kind === 'literal'
    ? [`${indent}/// The contract accepts only \`${swiftLiteral(field.shape.value)}\`.`]
    : [];
}

/**
 * The Swift condition under which every literal inside a decoded value is the
 * one the contract promised; undefined when there is none. A declared type
 * holds its own.
 */
export function promiseOf(
  shape: SwiftShape,
  value: string,
): { test: string; literal: string } | undefined {
  if (shape.kind === 'literal') {
    const literal = swiftLiteral(shape.value);
    return { test: `${value} == ${literal}`, literal };
  }
  if (shape.kind === 'null') return { test: `${value} == .null`, literal: 'null' };
  const inner =
    shape.kind === 'nullable'
      ? promiseOf(shape.inner, '$0')
      : shape.kind === 'array'
        ? promiseOf(shape.item, '$0')
        : shape.kind === 'map'
          ? promiseOf(shape.value, '$0')
          : undefined;
  if (!inner) return undefined;
  const { literal } = inner;
  if (shape.kind === 'nullable')
    return { test: `(${value}.map { ${inner.test} } ?? true)`, literal };
  return {
    test: `${value}${shape.kind === 'map' ? '.values' : ''}.allSatisfy { ${inner.test} }`,
    literal,
  };
}

const coding = (hashable: boolean) =>
  hashable ? 'Codable, Hashable, Sendable' : 'Codable, Sendable';

function structure(
  types: SwiftTypes,
  name: string,
  given: readonly SwiftField[],
  hashable: boolean,
  readOnly: boolean,
) {
  // Whoever reads an answer has no use for "absent" beside "null", and pays for it with a double
  // optional. Whoever sends one means something by each.
  const fields = readOnly
    ? given.map((field) =>
        !field.required && field.shape.kind === 'nullable'
          ? { ...field, shape: field.shape.inner, eitherNil: true }
          : { ...field, eitherNil: false },
      )
    : given.map((field) => ({ ...field, eitherNil: false }));
  const names = swiftNames(fields.map((field) => field.key));
  const members = fields.map((field) => {
    const plain = names.get(field.key) ?? field.key;
    const type = types.spell(field.shape);
    return {
      field,
      type,
      plain,
      prop: quoted(plain),
      declared: field.required ? type : `${type}?`,
      fixed: isFixed(field),
    };
  });
  const lines = [`public struct ${name}: ${coding(hashable)} {`];
  for (const { field, prop, declared, fixed } of members) {
    lines.push(
      ...docComment(field.description, '    '),
      ...literalNote(field, '    '),
      `    public ${fixed ? 'let' : 'var'} ${prop}: ${declared}`,
    );
  }
  if (members.length) lines.push('');
  const parameters = members
    .filter((member) => !member.fixed)
    .map(
      ({ prop, declared, field }) =>
        `${prop}: ${declared}${field.required ? '' : ' = nil'}`,
    );
  lines.push(
    ...signature('    public init', parameters, ' {'),
    ...members.map(
      ({ field, prop, fixed }) =>
        `        self.${prop} = ${fixed ? fixedValue(field.shape) : prop}`,
    ),
    '    }',
  );
  if (!members.length) return [...lines, '}'].join('\n');
  lines.push('', '    private enum CodingKeys: String, CodingKey {');
  for (const { field, plain, prop } of members)
    lines.push(
      `        case ${prop}${plain === field.key ? '' : ` = ${swiftString(field.key)}`}`,
    );
  lines.push('    }');
  // Synthesis reads an absent key and null alike, and takes any value for a literal.
  const apart = members.some(
    ({ field }) => !field.required || field.shape.kind === 'nullable',
  );
  const promised = members.flatMap(({ field, prop }) => {
    const promise = promiseOf(
      field.required ? field.shape : { kind: 'nullable', inner: field.shape },
      `self.${prop}`,
    );
    return promise
      ? [
          `        try fields.stitchPromise(${promise.test}, .${prop}, ${swiftString(promise.literal)})`,
        ]
      : [];
  });
  if (apart || promised.length)
    lines.push(
      '',
      '    public init(from decoder: any Decoder) throws {',
      '        let fields = try decoder.container(keyedBy: CodingKeys.self)',
      ...members.map(({ field, prop, type }) =>
        field.required
          ? `        self.${prop} = try fields.decode(${type}.self, forKey: .${prop})`
          : field.eitherNil
            ? `        self.${prop} = try fields.decodeIfPresent(${type}.self, forKey: .${prop})`
            : `        self.${prop} = try fields.stitchPresent(${type}.self, .${prop})`,
      ),
      ...promised,
      '    }',
    );
  if (apart)
    lines.push(
      '',
      '    public func encode(to encoder: any Encoder) throws {',
      '        var fields = encoder.container(keyedBy: CodingKeys.self)',
      ...members.map(
        ({ field, prop }) =>
          `        try fields.${field.required ? 'encode' : 'encodeIfPresent'}(self.${prop}, forKey: .${prop})`,
      ),
      '    }',
    );
  return [...lines, '}'].join('\n');
}

/** One line while it reads as one, a parameter per line after that. */
export function signature(head: string, parameters: readonly string[], tail: string) {
  const line = `${head}(${parameters.join(', ')})${tail}`;
  if (line.length <= 110) return [line];
  const indent = /^ */.exec(head)?.[0] ?? '';
  return [
    `${head}(`,
    ...parameters.map(
      (parameter, index) =>
        `${indent}    ${parameter}${index < parameters.length - 1 ? ',' : ''}`,
    ),
    `${indent})${tail}`,
  ];
}

function enumeration(name: string, values: readonly string[]) {
  const names = swiftNames(values, CASE_TAKEN);
  const cases = values.map((value) => ({
    value,
    name: quoted(names.get(value) ?? value),
  }));
  return [
    `public enum ${name}: StitchOpenEnum {`,
    ...cases.map((entry) => `    case ${entry.name}`),
    '    /// A value the contract did not list when this file was generated.',
    '    case unrecognized(String)',
    '',
    `    public static let allCases: [Self] = [${cases.map((entry) => `.${entry.name}`).join(', ')}]`,
    '',
    '    public init(rawValue: String) {',
    '        switch rawValue {',
    ...cases.map(
      (entry) => `        case ${swiftString(entry.value)}: self = .${entry.name}`,
    ),
    '        default: self = .unrecognized(rawValue)',
    '        }',
    '    }',
    '',
    '    public var rawValue: String {',
    '        switch self {',
    ...cases.map(
      (entry) => `        case .${entry.name}: return ${swiftString(entry.value)}`,
    ),
    '        case .unrecognized(let value): return value',
    '        }',
    '    }',
    '}',
  ].join('\n');
}

function jsonLiteral(value: Literal) {
  if (typeof value === 'string') return `.string(${swiftLiteral(value)})`;
  if (typeof value === 'boolean') return `.bool(${value})`;
  return `.${Number.isSafeInteger(value) ? 'integer' : 'number'}(${swiftLiteral(value)})`;
}

function condition(test: VariantTest) {
  switch (test.kind) {
    case 'type':
      return `value.is(.${test.type})`;
    case 'value':
      return `value.equals([${jsonLiteral(test.value)}])`;
    case 'field':
      return `${test.present ? '' : '!'}value.has(${swiftString(test.key)})`;
    case 'tag': {
      const accepted = test.values.map(jsonLiteral);
      return `value.tag(${swiftString(test.key)}, [${accepted.join(', ')}]${test.absent ? ', orAbsent: true' : ''})`;
    }
  }
}

/** The Swift case of every variant, in order. */
export function variantNames(variants: readonly SwiftVariant[]): string[] {
  const names = swiftNames(
    variants.map((variant) => variant.label),
    CASE_TAKEN,
  );
  return variants.map((variant) => quoted(names.get(variant.label) ?? variant.label));
}

function union(
  types: SwiftTypes,
  name: string,
  variants: readonly SwiftVariant[],
  hashable: boolean,
) {
  const names = variantNames(variants);
  const cases = variants.map((variant, index) => ({
    name: names[index],
    type: types.spell(variant.shape),
    tests: variant.tests.map(condition).join(', '),
  }));
  return [
    `public enum ${name}: ${coding(hashable)} {`,
    ...cases.map((entry) => `    case ${entry.name}(${entry.type})`),
    '    /// A variant the contract did not list when this file was generated, as it arrived.',
    '    case unrecognized(StitchJSON)',
    '',
    '    public init(from decoder: any Decoder) throws {',
    '        let value = StitchVariant(decoder)',
    ...cases.map(
      (entry, index) =>
        `        ${index ? '} else ' : ''}if ${entry.tests} {\n            self = .${entry.name}(try ${entry.type}(from: decoder))`,
    ),
    '        } else {',
    '            self = .unrecognized(try StitchJSON(from: decoder))',
    '        }',
    '    }',
    '',
    '    public func encode(to encoder: any Encoder) throws {',
    '        switch self {',
    ...cases.map(
      (entry) => `        case .${entry.name}(let value): try value.encode(to: encoder)`,
    ),
    '        case .unrecognized(let value): try value.encode(to: encoder)',
    '        }',
    '    }',
    '}',
  ].join('\n');
}

function body(
  types: SwiftTypes,
  name: string,
  shape: DeclaredShape,
  hashable: boolean,
  readOnly: boolean,
): string {
  switch (shape.kind) {
    case 'object':
      return structure(types, name, shape.fields, hashable, readOnly);
    case 'enum':
      return enumeration(name, shape.values);
    case 'union':
      return union(types, name, shape.variants, hashable);
  }
}

export function declaration(
  types: SwiftTypes,
  type: SwiftType,
  hashable: boolean,
): string {
  const { name = '', shape } = type;
  return [
    ...docComment(shape.description),
    body(types, name, shape, hashable, !type.directions.has('input')),
  ].join('\n');
}
