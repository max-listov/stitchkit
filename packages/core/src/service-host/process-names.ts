/** What the processes of a service are called in the list of processes. */

/** macOS keeps this much of the name of a process, and Linux 15 characters of it. */
const NAME_LENGTH = 31;
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** How the processes of a service are called. */
export interface ServiceProcesses {
  /** The product in small letters, for example `home`. */
  readonly product: string;
  /** What this service does: the process is `<product>-<role>`. Default `service`. */
  readonly role?: string;
  /**
   * What else the program does in processes of its own. `serviceHelper` of `stitchkit/process` starts
   * them, as `<product>-<helper>`. The guard of `runNativeCommand` needs no mention: it is always
   * `<product>-guard`.
   */
  readonly helpers?: readonly string[];
}

/** `home-service`, or a refusal when the system would cut the name or a person could not read it. */
export function processName(
  product: string,
  role: string,
  invalid: (message: string) => Error,
): string {
  const name = `${product}-${role}`;
  if (!NAME.test(name) || name.length > NAME_LENGTH)
    throw invalid(
      `a process is called by small letters, digits and hyphens, ${NAME_LENGTH} at most, got ${JSON.stringify(name)}`,
    );
  return name;
}

/** The name of the service itself, and every name its program has. */
export function processNames(
  { product, role = 'service', helpers = [] }: ServiceProcesses,
  invalid: (message: string) => Error,
): { readonly service: string; readonly names: ReadonlySet<string> } {
  const named = (each: string) => processName(product, each, invalid);
  return {
    service: named(role),
    names: new Set([role, 'guard', ...helpers].map(named)),
  };
}
