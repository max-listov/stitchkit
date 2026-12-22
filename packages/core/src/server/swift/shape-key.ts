/** When two shapes are one Swift type. */
import type { DeclaredShape, SwiftShape } from './schema';

/** Equal for two shapes exactly when one Swift declaration serves both. */
export function shapeKey(shape: SwiftShape): string {
  switch (shape.kind) {
    case 'scalar':
      return shape.type;
    case 'literal':
      return JSON.stringify(shape.value);
    case 'null':
    case 'json':
      return shape.kind;
    case 'array':
      return `[${shapeKey(shape.item)}]`;
    case 'map':
      return `[:${shapeKey(shape.value)}]`;
    case 'nullable':
      return `${shapeKey(shape.inner)}?`;
    default:
      return `${shape.id === undefined ? '' : `#${shape.id}`}${structureKey(shape)}`;
  }
}

function structureKey(shape: DeclaredShape): string {
  switch (shape.kind) {
    case 'enum':
      return `enum${JSON.stringify([...shape.values].sort())}`;
    case 'object':
      return `{${shape.fields
        .map(
          (field) =>
            `${JSON.stringify(field.key)}${field.required ? '' : '?'}:${shapeKey(field.shape)}`,
        )
        .sort()
        .join(',')}}`;
    case 'union':
      return `(${shape.variants
        .map((variant) => shapeKey(variant.shape))
        .sort()
        .join('|')})`;
  }
}
