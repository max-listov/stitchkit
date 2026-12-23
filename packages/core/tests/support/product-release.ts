/**
 * Releases of made-up products that follow the contract for real: signed checksums, and an
 * `install.sh` that verifies them, keeps one lock, refuses a downgrade and replaces by a rename.
 */
import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PRODUCT_RELEASE_SCHEMA,
  type ProductDescription,
  type ProductRequirement,
} from '../../src/entrypoints/products';

import type {
  ProductApplyOptions,
  ProductInstaller,
  ProductPlanOptions,
  ProductStatusOptions,
} from '../../src/entrypoints/products/install';

interface OneProduct extends Pick<ProductPlanOptions, 'limits' | 'signal'> {
  readonly product: string;
  readonly version?: string;
}

export interface SigningKey {
  readonly privateKey: KeyObject;
  readonly publicKey: string;
}

export function signingKey(): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/** A product whose `status` and `--version` answer from its own file. */
function productScript(id: string, version: string, brief: string): string {
  return `#!/bin/bash
if [ "$1" = --version ]; then echo "${id} ${version}"; exit 0; fi
if [ "$1 $2 $3" = "status --brief --json" ]; then ${brief}; fi
exit 2
`;
}

/** The knobs are read from the environment, so one signed installer serves every case. */
const INSTALLER = `#!/bin/bash
set -eu
TOOL=__TOOL__
FROM=""; VERSION=""; PUBKEY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --pubkey) PUBKEY="$2"; shift 2 ;;
    --from) FROM="$2"; shift 2 ;;
    --no-install-bun|--json) shift ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
done
[ -n "$FROM" ] || FROM="$DEMO_RELEASES/$TOOL/v$VERSION"
"$DEMO_RUNTIME" "$DEMO_RELEASES/verify.mjs" "$FROM" "$PUBKEY" || exit 3
if ! mkdir "$HOME/.$TOOL.lock" 2>/dev/null; then echo "another installation is running" >&2; exit 2; fi
trap 'rmdir "$HOME/.$TOOL.lock"' EXIT
BIN="$HOME/.local/bin/$TOOL"
OLD=""
[ ! -x "$BIN" ] || OLD="$("$BIN" --version | cut -d' ' -f2)"
echo "installing $TOOL $VERSION"
[ -z "\${DEMO_SECRET:-}" ] || echo "secret seen"
if [ "\${DEMO_REFUSE_TOOL:-}" = "$TOOL" ]; then echo "not this one" >&2; exit 2; fi
if [ -n "\${DEMO_REFUSE:-}" ]; then echo "$DEMO_REFUSE" >&2; exit 2; fi
if [ -n "\${DEMO_LIE:-}" ]; then echo '{}'; exit 0; fi
if [ -n "\${DEMO_HANG_BEFORE:-}" ]; then sleep 30; fi
mkdir -p "$HOME/.local/bin"
cp "$FROM/$TOOL" "$BIN.new"; chmod 755 "$BIN.new"; mv "$BIN.new" "$BIN"
if [ -n "\${DEMO_HANG_AFTER:-}" ]; then sleep 30; fi
if [ -z "$OLD" ]; then ACTION=installed; FROM_JSON=null; else ACTION=updated; FROM_JSON="\\"$OLD\\""; fi
[ "$OLD" != "$VERSION" ] || ACTION=noop
echo "$TOOL" >>"$HOME/order"
echo "{\\"tool\\":\\"$TOOL\\",\\"action\\":\\"$ACTION\\",\\"fromVersion\\":$FROM_JSON,\\"toVersion\\":\\"$VERSION\\"}"
`;

/** What an installer checks itself; in a file because macOS has no `openssl` that knows Ed25519. */
const VERIFY = `import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
const [folder, key] = process.argv.slice(2);
const read = (name) => readFileSync(folder + '/' + name);
const sums = read('SHA256SUMS');
const signature = read('SHA256SUMS.sig');
const known = createPublicKey(readFileSync(key));
const parts = [signature.subarray(0, 64), signature.subarray(64)].filter((part) => part.length === 64);
if (!parts.some((part) => verify(null, sums, known, part))) {
  console.error('the signature does not match');
  process.exit(3);
}
for (const line of sums.toString().trim().split('\\n')) {
  const [expected, name] = line.split('  ');
  // A build for another machine may be left out of a folder.
  if (name.startsWith('build-') && !existsSync(folder + '/' + name)) continue;
  if (createHash('sha256').update(read(name)).digest('hex') !== expected) {
    console.error(name + ' does not match');
    process.exit(3);
  }
}
`;

export interface ReleaseInput {
  readonly tool: string;
  readonly version: string;
  readonly requires?: readonly ProductRequirement[];
  readonly keys: readonly SigningKey[];
  /** Fields over the brief status, or the shell that answers instead of it. */
  readonly status?: object | string;
  /** What the manifest says when it is not the truth. */
  readonly manifest?: object;
  /** Machines with a file of their own in the release, as `build-<platform>-<arch>`. */
  readonly builds?: readonly { readonly platform: string; readonly arch: string }[];
}

/** A folder standing for a set of GitHub repositories: `<root>/<tool>/v<version>/<file>`. */
export class ReleaseShelf {
  readonly root = mkdtempSync(join(tmpdir(), 'stitchkit-products-'));
  readonly home = join(this.root, 'home');
  readonly requested: string[] = [];
  readonly #latest = new Map<string, string>();

  constructor() {
    mkdirSync(this.home);
    writeFileSync(join(this.root, 'verify.mjs'), VERIFY);
  }

  folder(tool: string, version: string): string {
    return join(this.root, tool, `v${version}`);
  }

  /** Publish one release and make it the latest. */
  publish(input: ReleaseInput): string {
    const { tool, version, status } = input;
    const folder = this.folder(tool, version);
    mkdirSync(folder, { recursive: true });
    const brief =
      typeof status === 'string'
        ? status
        : `echo '${JSON.stringify({ tool, version, configured: true, daemonState: 'running', update: null, ...status })}'; exit 0`;
    const files = new Map([
      [tool, productScript(tool, version, brief)],
      ['install.sh', INSTALLER.replace('__TOOL__', tool)],
    ]);
    const builds = new Map(
      input.builds?.map((build) => [`build-${build.platform}-${build.arch}`, build]),
    );
    for (const name of builds.keys()) files.set(name, `${name} ${version}`);
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const manifest = JSON.stringify({
      schema: PRODUCT_RELEASE_SCHEMA,
      tool,
      version,
      builtAt: '2026-12-22T16:00:00Z',
      requires: input.requires ?? [],
      assets: [...files].map(([name, text]) => ({
        name,
        platform: 'any',
        arch: 'any',
        ...builds.get(name),
        kind: name === 'install.sh' ? 'installer' : 'package',
        sha256: digest(text),
        bytes: Buffer.byteLength(text),
      })),
      ...input.manifest,
    });
    files.set('manifest.json', manifest);
    for (const [name, text] of files) writeFileSync(join(folder, name), text);
    const sums = [...files].map(([name, text]) => `${digest(text)}  ${name}\n`).join('');
    writeFileSync(join(folder, 'SHA256SUMS'), sums);
    writeFileSync(
      join(folder, 'SHA256SUMS.sig'),
      Buffer.concat(
        input.keys.map((key) => sign(null, Buffer.from(sums), key.privateKey)),
      ),
    );
    this.#latest.set(tool, version);
    return folder;
  }

  /** Put a published version on the machine by another way than its installer. */
  install(tool: string, version: string): void {
    const bin = join(this.home, '.local/bin');
    mkdirSync(bin, { recursive: true });
    copyFileSync(join(this.folder(tool, version), tool), join(bin, tool));
    chmodSync(join(bin, tool), 0o755);
  }

  /** What `https://github.com/example/<tool>/releases/…` answers. */
  readonly fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    this.requested.push(url);
    const [, tool, rest] =
      /^https:\/\/github\.com\/example\/([^/]+)\/releases\/(.+)$/.exec(url) ?? [];
    const latest = this.#latest.get(tool ?? '');
    const path = rest
      ?.replace(/^latest\/download/, `v${latest}`)
      .replace(/^download\//, '');
    try {
      return new Response(readFileSync(join(this.root, tool ?? '-', path ?? '-')));
    } catch {
      return new Response('Not Found', { status: 404 });
    }
  };

  remove(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

/** What the made-up installers need from the environment of the machine. */
export function installerEnv(shelf: ReleaseShelf): Record<string, string> {
  return {
    HOME: shelf.home,
    PATH: '/usr/bin:/bin',
    DEMO_RELEASES: shelf.root,
    DEMO_RUNTIME: process.execPath,
  };
}

export function productDescription(
  tool: string,
  publicKeys: Record<string, string>,
): ProductDescription {
  return {
    id: tool,
    label: tool,
    repository: `example/${tool}`,
    command: tool,
    publicKeys,
  };
}

/** The usual case, a list of one: its entry of the plan beside the plan itself. */
export async function planOne(
  installer: ProductInstaller,
  { product, version, ...rest }: OneProduct,
) {
  const versions = version === undefined ? undefined : { [product]: version };
  const plan = await installer.plan({
    products: [product],
    ...(versions && { versions }),
    ...rest,
  });
  const [planned] = plan.products;
  if (!planned) throw new Error('the plan has no entry for its product');
  return { ...planned, machine: plan.machine, steps: plan.steps, digest: plan.digest };
}

/** Apply a list of one; the outcome of the step that decided it stands for the whole. */
export async function applyOne(
  installer: ProductInstaller,
  {
    product,
    version,
    ...rest
  }: OneProduct & Pick<ProductApplyOptions, 'digest' | 'onEvent'>,
) {
  const versions = version === undefined ? undefined : { [product]: version };
  const answer = await installer.apply({
    products: [product],
    ...(versions && { versions }),
    ...rest,
  });
  const decisive = answer.steps.find(({ outcome }) => outcome !== 'done');
  return {
    ...answer,
    outcome: decisive?.outcome ?? answer.outcome,
    reason: decisive?.reason ?? null,
  };
}

export async function statusOne(
  installer: ProductInstaller,
  product: string,
  options: Omit<ProductStatusOptions, 'products'> = {},
) {
  const [state] = await installer.status({ products: [product], ...options });
  if (!state) throw new Error('no state for the product');
  return state;
}
