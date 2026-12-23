/**
 * A loaded environment a test can override: one object the application imports
 * once, whose values a test replaces through `load` again and gives back.
 *
 * The object answers each variable from the current load, so modules that read
 * it see an override without being handed a new object; it cannot be written,
 * and it shows itself with the secrets masked, as `load`'s result does.
 */
import { envValuesAsDeclared } from '../internal/typed';
import { maskedValues, showAs } from './secret';
import { guardServerVariables } from './sides';
import type { EnvHandle, EnvShape, EnvSource, EnvValues } from './types';

export interface EnvHandleInput<S extends EnvShape> {
  /** The variables the object answers for: every one on a server, the browser's in a browser. */
  readonly names: readonly string[];
  /** In a browser, the variables reading which is refused by name. */
  readonly serverNames: ReadonlySet<string>;
  readonly secretNames: ReadonlySet<string>;
  readonly allowOverride: boolean;
  /** One load, with the override layer over every other source. */
  readonly load: (override: EnvSource | undefined) => EnvValues<S>;
}

/** The raw values with an override applied: a value replaces, `undefined` or `''` unsets. */
export function withOverride(
  raw: Readonly<Record<string, string>>,
  override: EnvSource | undefined,
): Record<string, string> {
  if (override === undefined) return { ...raw };
  const unset = new Set(
    Object.entries(override)
      .filter(([, value]) => value === undefined || value === '')
      .map(([name]) => name),
  );
  const replaced = Object.entries(override).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '',
  );
  return {
    ...Object.fromEntries(Object.entries(raw).filter(([name]) => !unset.has(name))),
    ...Object.fromEntries(replaced),
  };
}

export function createEnvHandle<S extends EnvShape>(
  input: EnvHandleInput<S>,
): EnvHandle<S> {
  let layer: EnvSource | undefined;
  let current = input.load(undefined);
  const view: Record<string, unknown> = {};
  for (const name of input.names) {
    Object.defineProperty(view, name, {
      get: () => Reflect.get(current, name),
      enumerable: true,
    });
  }
  showAs(view, () => maskedValues(current, input.secretNames));
  Object.freeze(view);
  const env = envValuesAsDeclared<EnvValues<S>>(
    input.serverNames.size === 0 ? view : guardServerVariables(view, input.serverNames),
  );
  return {
    env,
    override(values) {
      if (!input.allowOverride) {
        throw new TypeError(
          'override is refused: this environment was loaded without allowOverride — pass it for a test run',
        );
      }
      const previous = { current, layer };
      const next = { ...layer, ...values };
      // A refused override throws here and leaves the current values as they were.
      current = input.load(next);
      layer = next;
      return () => {
        current = previous.current;
        layer = previous.layer;
      };
    },
  };
}
