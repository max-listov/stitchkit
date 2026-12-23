/**
 * Every declared type of one generated client: which shapes are the same type,
 * and what each is called.
 */
import { capital, typeWord } from './names';
import { type DeclaredShape, isDeclared, type SwiftShape } from './schema';
import { shapeKey } from './shape-key';

/** One place a type is used: inside which type, and under which word. */
interface Use {
  readonly owner: SwiftType | undefined;
  readonly word: string;
}

export interface SwiftType {
  readonly key: string;
  shape: DeclaredShape;
  readonly location: string;
  readonly uses: Use[];
  readonly directions: Set<'input' | 'output'>;
  name?: string;
  /** The file it is written to: its operations', or the shared one. */
  group?: string;
}

/** An operation's own name for a type that is called something else. */
export interface SwiftAlias {
  readonly name: string;
  readonly group: string;
  readonly type: string;
}

export interface TypeRoot {
  readonly shape: SwiftShape;
  readonly name: string;
  /** Operations that belong together: the types only they use are written side by side. */
  readonly group: string;
  readonly io: 'input' | 'output';
  readonly location: string;
}

/** What generated Swift says itself: a declaration under one of these names would capture it. */
const RESERVED = new Set(
  `String Int64 Double Bool Optional Array Dictionary Codable Encodable Decodable Encoder Decoder
  CodingKey CodingKeys Hashable Sendable CaseIterable RawRepresentable Error Any Type Protocol Self
  Data Date TimeInterval AsyncThrowingStream`.split(/\s+/),
);

export class SwiftTypes {
  private readonly types = new Map<string, SwiftType>();
  private readonly pins = new Map<string, { pin: string; type?: SwiftType }>();
  private readonly taken = new Map<string, string>();
  private readonly roots: TypeRoot[] = [];
  /** Shapes that stand inside another type somewhere. */
  private readonly nested = new Set<string>();
  /** What the contract's own module calls a shape; more than one name is no name. */
  private readonly exported = new Map<string, Set<string>>();

  /** `runtime` are the names of the generated client itself, which a type would capture. */
  constructor(private readonly runtime: ReadonlySet<string>) {}

  private captures(name: string) {
    return RESERVED.has(name) || this.runtime.has(name);
  }

  /** Keep a name for the client's own declarations. */
  reserve(name: string, location: string) {
    const previous = this.taken.get(name);
    if (previous !== undefined || this.captures(name))
      throw new TypeError(
        `${location}: Swift type name ${name} is taken by ${previous ?? 'the generated code'}`,
      );
    this.taken.set(name, location);
  }

  /** Call every use of a shape by a chosen name; the response side of a schema comes first. */
  pin(name: string, shape: SwiftShape) {
    const location = `types.${name}`;
    const inner = shape.kind === 'nullable' ? shape.inner : shape;
    if (!isDeclared(inner))
      throw new TypeError(
        `${location}: only an object, an enum or a union has a Swift type`,
      );
    if (!/^\p{Lu}[\p{L}\p{N}]*$/u.test(name))
      throw new TypeError(`${location}: expected a Swift type name`);
    const key = shapeKey(inner);
    const previous = this.pins.get(key);
    if (previous && previous.pin !== name)
      throw new TypeError(`${location}: the same shape is already named ${previous.pin}`);
    if (previous) return;
    this.pins.set(key, { pin: name });
  }

  /**
   * One side of an operation. Its name always exists — as the type itself or as
   * an alias of the type it shares — so it survives a schema that parts ways.
   */
  root(root: TypeRoot) {
    this.roots.push(root);
    this.scan(root.shape, true);
  }

  /** Offer the name an exported schema has in its module, for types that have none better. */
  suggest(name: string, shape: SwiftShape, io: 'input' | 'output') {
    const inner = shape.kind === 'nullable' ? shape.inner : shape;
    const base = typeWord(name.replace(/Schema$/, ''), false);
    // A single field says too little: any `{ ok }` would become somebody's receipt.
    if (!isDeclared(inner) || !/^\p{Lu}/u.test(base)) return;
    if (inner.kind === 'object' && inner.fields.length < 2) return;
    const key = shapeKey(inner);
    const names = this.exported.get(key) ?? new Set();
    this.exported.set(key, names);
    if (io === 'output' || !names.has(base))
      names.add(io === 'input' && this.offers(base) ? `${base}Input` : base);
  }

  private offers(name: string) {
    return [...this.exported.values()].some((names) => names.has(name));
  }

  private scan(shape: SwiftShape, root: boolean): void {
    if (shape.kind === 'array') this.scan(shape.item, false);
    else if (shape.kind === 'map') this.scan(shape.value, false);
    else if (shape.kind === 'nullable') this.scan(shape.inner, root);
    if (!isDeclared(shape)) return;
    if (!root) {
      const key = shapeKey(shape);
      if (this.nested.has(key)) return;
      this.nested.add(key);
    }
    if (shape.kind === 'object')
      for (const field of shape.fields) this.scan(field.shape, false);
    if (shape.kind === 'union')
      for (const variant of shape.variants) this.scan(variant.shape, false);
  }

  /**
   * What makes two uses one type. The input of an operation is the form of its
   * own call, so an equal form of another call is not the same type — unless
   * the shape has a name or stands inside a type as well.
   */
  private keyOf(shape: DeclaredShape, root?: { name: string; io: 'input' | 'output' }) {
    const key = shapeKey(shape);
    const own =
      root?.io === 'input' &&
      shape.id === undefined &&
      !this.pins.has(key) &&
      !this.nested.has(key);
    return own ? `${root.name}=${key}` : key;
  }

  /** Give every type its name. No root is accepted afterwards. */
  settle(): { types: SwiftType[]; aliases: SwiftAlias[] } {
    for (const root of this.roots)
      this.visit(root.shape, undefined, '', false, root.io, root.location, root.name);
    const all = [...this.types.values()];
    this.namePinned();
    this.nameIdentified(all);
    const roots = this.roots.flatMap((root) => {
      const type = this.declared(root.shape, root);
      return type ? [{ ...root, type }] : [];
    });
    for (const { name, group, location, type } of roots) {
      if (type.name === name) continue;
      this.reserve(name, location);
      if (type.uses.every((use) => !use.word)) {
        type.name ??= name;
        type.group ??= group;
      }
    }
    this.nameExported(all);
    this.nameShared(
      all.filter((type) => type.name === undefined && type.uses.length > 1),
    );
    for (const type of all) this.nameOf(type);
    for (const type of all) this.groupOf(type);
    const byName = (a: { name?: string }, b: { name?: string }) =>
      (a.name ?? '') < (b.name ?? '') ? -1 : 1;
    return {
      types: all.sort(byName),
      aliases: roots
        .flatMap(({ name, group, type }) =>
          type.name === undefined || type.name === name
            ? []
            : [{ name, group, type: type.name }],
        )
        .sort(byName),
    };
  }

  /** The declared type a shape is, through null. */
  declared(shape: SwiftShape, root: TypeRoot): SwiftType | undefined {
    const inner = shape.kind === 'nullable' ? shape.inner : shape;
    return isDeclared(inner) ? this.types.get(this.keyOf(inner, root)) : undefined;
  }

  private visit(
    shape: SwiftShape,
    owner: SwiftType | undefined,
    word: string,
    entry: boolean,
    io: 'input' | 'output',
    location: string,
    root?: string,
  ): void {
    if (!isDeclared(shape)) {
      if (shape.kind === 'array')
        this.visit(shape.item, owner, word, true, io, `${location}[]`, root);
      if (shape.kind === 'map')
        this.visit(shape.value, owner, word, true, io, `${location}{}`, root);
      if (shape.kind === 'nullable')
        this.visit(shape.inner, owner, word, entry, io, location, root);
      return;
    }
    const key = this.keyOf(
      shape,
      root === undefined || entry ? undefined : { name: root, io },
    );
    const pinned = this.pins.get(key);
    const known = this.types.get(key);
    const type: SwiftType = known ?? {
      key,
      shape,
      location,
      uses: [],
      directions: new Set(),
    };
    if (known) known.shape = merged(known.shape, shape);
    else this.types.set(key, type);
    if (pinned) pinned.type = type;
    type.directions.add(io);
    const called = word ? typeWord(word, entry) : root && entry ? `${root}Item` : '';
    if (!type.uses.some((use) => use.owner === owner && use.word === called))
      type.uses.push({ owner, word: called });
    if (shape.kind === 'object') {
      for (const field of shape.fields)
        this.visit(field.shape, type, field.key, false, io, `${location}.${field.key}`);
    }
    if (shape.kind === 'union') {
      for (const variant of shape.variants)
        this.visit(variant.shape, type, variant.label, false, io, location);
    }
  }

  /** The two sides of a schema with defaults differ: the response then keeps the plain name. */
  private namePinned() {
    const names = new Set([...this.pins.values()].map(({ pin }) => pin));
    for (const name of names) {
      const used = [...this.pins.values()].flatMap(({ pin, type }) =>
        pin === name && type ? [type] : [],
      );
      const [first, second] = used;
      if (!first)
        throw new TypeError(`types.${name}: no selected operation uses this schema`);
      this.reserve(name, `types.${name}`);
      first.name = name;
      if (!second) continue;
      this.reserve(`${name}Input`, `types.${name}`);
      second.name = `${name}Input`;
    }
  }

  /** A schema's own id names it; its input side is set apart only when it differs. */
  private nameIdentified(all: readonly SwiftType[]) {
    const byId = new Map<string, SwiftType[]>();
    for (const type of all) {
      if (type.name !== undefined || type.shape.id === undefined) continue;
      byId.set(type.shape.id, [...(byId.get(type.shape.id) ?? []), type]);
    }
    for (const [id, types] of byId) {
      const base = typeWord(id, false);
      for (const type of types) {
        const name =
          types.length > 1 && !type.directions.has('output') ? `${base}Input` : base;
        this.reserve(name, type.location);
        type.name = name;
      }
    }
  }

  /** The author's own name, for types that stand inside others. */
  private nameExported(all: readonly SwiftType[]) {
    for (const type of all) {
      if (type.name !== undefined) continue;
      const [name, ...others] = this.exported.get(type.key) ?? [];
      if (
        name === undefined ||
        others.length ||
        this.taken.has(name) ||
        this.captures(name)
      )
        continue;
      this.reserve(name, type.location);
      type.name = name;
    }
  }

  /** With the one type that uses it, or among the shared. */
  private groupOf(type: SwiftType): string {
    const [use] = type.uses;
    type.group ??=
      type.uses.length === 1 && use?.owner && !this.pins.has(type.key)
        ? this.groupOf(use.owner)
        : 'Shared';
    return type.group;
  }

  /**
   * A shape used in several places is called what its fields are called. When
   * several shapes share the word, the most used one has it and the others are
   * named after the first place they stand in.
   */
  private nameShared(shared: readonly SwiftType[]) {
    const claims = new Map<string, { type: SwiftType; uses: number }>();
    for (const type of shared) {
      const words = new Map<string, number>();
      for (const { word } of type.uses)
        if (word) words.set(word, (words.get(word) ?? 0) + 1);
      const [first] = [...words].sort(([, a], [, b]) => b - a);
      if (!first) continue;
      const claim = claims.get(first[0]);
      const uses = type.uses.length;
      // An equal count is settled by the shapes, so the order of a contract changes no name.
      if (
        !claim ||
        claim.uses < uses ||
        (claim.uses === uses && type.key < claim.type.key)
      )
        claims.set(first[0], { type, uses: type.uses.length });
    }
    for (const [word, { type }] of claims) {
      if (this.taken.has(word)) continue;
      const name = this.captures(word) ? `${word}Value` : word;
      this.reserve(name, type.location);
      type.name = name;
    }
  }

  private nameOf(type: SwiftType): string {
    if (type.name !== undefined) return type.name;
    const use = type.uses.find((candidate) => candidate.word);
    const base = `${use?.owner ? this.nameOf(use.owner) : ''}${capital(use?.word ?? '')}`;
    let name = base;
    for (let copy = 2; this.taken.has(name) || this.captures(name); copy += 1)
      name = `${base}${copy}`;
    this.reserve(name, type.location);
    type.name = name;
    return name;
  }

  /**
   * The Swift spelling of a shape at one place. An operation calls its own side
   * by its own name (`root`); `prefix` leads to the declared types.
   */
  spell(shape: SwiftShape, root?: string, prefix = ''): string {
    switch (shape.kind) {
      case 'scalar':
      case 'literal':
        return shape.type;
      case 'null':
      case 'json':
        return 'StitchJSON';
      case 'array':
        return `[${this.spell(shape.item, undefined, prefix)}]`;
      case 'map':
        return `[String: ${this.spell(shape.value, undefined, prefix)}]`;
      case 'nullable':
        return `${this.spell(shape.inner, root, prefix)}?`;
      default: {
        const name = root ?? this.types.get(shapeKey(shape))?.name;
        if (!name) throw new Error(`Swift type without a name: ${shapeKey(shape)}`);
        return prefix + name;
      }
    }
  }
}

/**
 * One declaration serves many places: keep only the words all of them say, and
 * a tag where any union tells its variants apart by it.
 */
function merged(given: DeclaredShape, other: DeclaredShape): DeclaredShape {
  const { description: own, ...bare } = given;
  const known: DeclaredShape =
    own !== undefined && own === other.description ? given : bare;
  if (known.kind !== 'object' || other.kind !== 'object') return known;
  return {
    ...known,
    fields: known.fields.map((field) => {
      const { description, ...rest } = field;
      const said = other.fields.find((candidate) => candidate.key === field.key);
      const kept =
        description !== undefined && said?.description === description ? field : rest;
      return said?.shape.kind === 'literal' && said.shape.tag
        ? { ...kept, shape: said.shape }
        : kept;
    }),
  };
}
