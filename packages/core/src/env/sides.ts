/**
 * Which side of an application a variable lives on.
 *
 * A browser variable is one whose name starts with the client prefix
 * (`NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`): the prefix is the rule a bundler uses
 * to decide which values it writes into a browser bundle, so the name alone
 * says where the value can be. A shared variable (`NODE_ENV`) is written into
 * both bundles without a prefix. A `fromPage` variable is read by the browser
 * from the page the server renders, never from a bundle. Every other variable
 * is a server variable.
 */
import type { z } from 'zod';
import { EnvError } from './issues';
import { isMarkedSecret } from './secret';

/** How a definition splits its variables between the browser and the server. */
export interface EnvSides {
  /** A browser variable's name starts with it. Absent: every variable is a server variable. */
  readonly clientPrefix?: string;
  /** Variables both sides read without a prefix, such as `NODE_ENV`. */
  readonly shared: ReadonlySet<string>;
  /** Variables the browser reads from the page the server renders. */
  readonly fromPage: ReadonlySet<string>;
}

/** The names a browser holds: every variable with the client prefix, and every shared one. */
export function browserNames(
  shape: Readonly<Record<string, z.ZodType>>,
  sides: EnvSides,
): string[] {
  const { clientPrefix } = sides;
  return Object.keys(shape).filter(
    (name) =>
      sides.shared.has(name) ||
      (clientPrefix !== undefined && name.startsWith(clientPrefix)),
  );
}

/** Every name a browser can read: the bundled ones and the ones the page brings. */
export function visibleInBrowser(
  shape: Readonly<Record<string, z.ZodType>>,
  sides: EnvSides,
): string[] {
  return [...browserNames(shape, sides), ...sides.fromPage];
}

/**
 * Refuse a `fromPage` variable the page cannot bring: one not declared, one a
 * bundler would write into the bundle anyway (it carries the prefix or is
 * shared), and one marked `secret()` — the page is as public as a bundle.
 */
function checkFromPage(
  shape: Readonly<Record<string, z.ZodType>>,
  sides: EnvSides,
): void {
  const { clientPrefix } = sides;
  for (const name of sides.fromPage) {
    const schema = shape[name];
    if (schema === undefined)
      throw new TypeError(`fromPage names ${name}, which is not declared`);
    if (clientPrefix !== undefined && name.startsWith(clientPrefix)) {
      throw new TypeError(
        `${name} starts with ${clientPrefix}: a bundler writes it into the bundle, so the page cannot bring it`,
      );
    }
    if (sides.shared.has(name)) {
      throw new TypeError(
        `${name} is shared, and fromPage names a variable read from the page only`,
      );
    }
    if (isMarkedSecret(schema)) {
      throw new TypeError(
        `${name} is read from the page, where it cannot be secret: anyone who opens the page reads it`,
      );
    }
  }
}

/**
 * Refuse a split the bundler cannot honour: a shared variable that is not
 * declared or already carries the prefix, and a browser variable marked
 * secret — a bundler writes it into a file anyone can download.
 */
export function checkSides(
  shape: Readonly<Record<string, z.ZodType>>,
  sides: EnvSides,
): void {
  const { clientPrefix } = sides;
  if (clientPrefix !== undefined && clientPrefix === '') {
    throw new TypeError('clientPrefix names a prefix; leave it out when there is none');
  }
  for (const name of sides.shared) {
    if (!Object.hasOwn(shape, name))
      throw new TypeError(`shared names ${name}, which is not declared`);
    if (clientPrefix !== undefined && name.startsWith(clientPrefix)) {
      throw new TypeError(
        `${name} starts with ${clientPrefix}: it is a browser variable already`,
      );
    }
  }
  for (const name of browserNames(shape, sides)) {
    const schema = shape[name];
    if (schema !== undefined && isMarkedSecret(schema)) {
      throw new TypeError(
        `${name} is read in the browser, where it cannot be secret: a bundler writes it into the bundle`,
      );
    }
  }
  checkFromPage(shape, sides);
}

/** Two definitions joined by `extend` must agree on the prefix. */
export function joinSides(own: EnvSides, more: EnvSides): EnvSides {
  if (more.clientPrefix !== undefined && more.clientPrefix !== own.clientPrefix) {
    throw new TypeError(
      `extend joins a definition with clientPrefix ${more.clientPrefix} to one with ${own.clientPrefix ?? 'none'}`,
    );
  }
  return {
    ...own,
    shared: new Set([...own.shared, ...more.shared]),
    fromPage: new Set([...own.fromPage, ...more.fromPage]),
  };
}

/**
 * Whether this code runs on a server. A page has a `document`; a server,
 * Deno, an edge runtime and a test without a DOM do not. `isServer` decides
 * where the guess would be wrong.
 */
export function runsOnServer(isServer: boolean | undefined): boolean {
  return isServer ?? Reflect.get(globalThis, 'document') === undefined;
}

/**
 * The loaded environment as a browser sees it: reading a server variable is
 * refused by name instead of answering `undefined`, which would read as "not
 * configured" and send the request to a wrong default.
 */
export function guardServerVariables<T extends object>(
  values: T,
  serverNames: ReadonlySet<string>,
): T {
  return new Proxy(values, {
    get(target, property, receiver) {
      if (typeof property === 'string' && serverNames.has(property)) {
        throw new EnvError([
          {
            reason: 'server-only',
            name: property,
            message: 'is a server variable and is not available in the browser',
          },
        ]);
      }
      return Reflect.get(target, property, receiver);
    },
  });
}
