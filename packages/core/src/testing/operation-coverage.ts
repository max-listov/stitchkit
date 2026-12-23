/**
 * Which operations of an application's contracts one of its surfaces leaves out: its app does not
 * call them, or its command line does not have them.
 */
import type { ContractDef, EndpointDef } from '../contract/define';
import type { Transport } from '../contract/transports';

/** Configuration for {@link checkOperationCoverage}. */
export interface OperationCoverageConfig {
  /** The contracts by the name their client has: `{ home: homeContract }` for `client.home`. */
  readonly contracts: Readonly<Record<string, Pick<ContractDef, 'endpoints'>>>;
  /**
   * What has to cover them. `sources`: the text of the app's files, in Swift or TypeScript, where a
   * call reads `.home.set(` or, for a live feed, `.home.followWatch(`. `surface`: the contract
   * exposes the operation there, for example `'CLI'`.
   */
  readonly by: { readonly sources: readonly string[] } | { readonly surface: Transport };
  /** Operations that are left out on purpose, as `home.set`, each with the reason. */
  readonly exceptions?: Readonly<Record<string, string>>;
}

/** What {@link checkOperationCoverage} found; both lists are empty when everything is as declared. */
export interface OperationCoverage {
  /** Operations that are not covered and have no exception. */
  readonly missing: readonly string[];
  /** Exceptions that name no operation, or one that is covered by now. */
  readonly stale: readonly string[];
}

/** A comment names an operation without calling it. */
const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Compares the operations of the contracts with a surface. Take the contracts from the exports of
 * your contract package, so that a new one cannot be forgotten in a list.
 */
export function checkOperationCoverage(
  config: OperationCoverageConfig,
): OperationCoverage {
  const { by, exceptions = {} } = config;
  const text = 'sources' in by ? by.sources.map(withoutComments).join('\n') : '';
  const isCovered = (service: string, name: string, endpoint: EndpointDef) => {
    if ('surface' in by) {
      const expose: readonly Transport[] | undefined = endpoint.expose;
      return expose?.includes(by.surface) ?? by.surface !== 'CLI';
    }
    const follow = `follow${name.charAt(0).toUpperCase()}${name.slice(1)}`;
    const call = `\\.${literal(service)}\\s*\\.\\s*\`?(?:${literal(name)}|${literal(follow)})_?\`?\\s*(?:\\(|\\.withOptions)`;
    return new RegExp(call).test(text);
  };
  const operations = new Map<string, boolean>();
  for (const [service, contract] of Object.entries(config.contracts))
    for (const [name, endpoint] of Object.entries(contract.endpoints))
      operations.set(`${service}.${name}`, isCovered(service, name, endpoint));
  return {
    missing: [...operations]
      .filter(([operation, covered]) => !covered && !Object.hasOwn(exceptions, operation))
      .map(([operation]) => operation),
    stale: Object.keys(exceptions).filter(
      (operation) => operations.get(operation) !== false,
    ),
  };
}
