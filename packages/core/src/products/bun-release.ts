/**
 * Bun as something a release may require: found in its own GitHub releases, checked against the
 * checksums they publish over HTTPS (Bun signs nothing with a key an application could pin), and
 * put in place by a rename, so the previous one works until the new one does.
 */
import { z } from 'zod';
import type { SafeFetch } from '../internal/safe-fetch';
import { shellQuote } from '../internal/shell-quote';
import type { MachineFacts } from './machine-reading';
import { MACHINE_PATH, MACHINE_SHA256, MACHINE_WORKDIR } from './machine-script';
import { violation } from './reason';
import { ProductVersionSchema } from './release';
import { download, ProductReleaseError } from './sealed-release';

const RELEASES = 'https://github.com/oven-sh/bun/releases/download';
const LATEST = 'https://api.github.com/repos/oven-sh/bun/releases/latest';

/** Where Bun is put: the user's `~/.bun/bin`, or `/usr/local` for every user and every service. */
export type BunLocation = 'home' | 'system';

/** One archive of Bun for one machine. */
export interface BunRelease {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
}

/** GitHub's answer, down to the one field used here: the tag is `bun-v<version>`. */
const LatestReleaseSchema = z
  .string()
  .transform((text, ctx): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'not JSON' });
      return z.NEVER;
    }
  })
  .pipe(
    z.object({
      tag_name: z
        .string()
        .transform((tag) => tag.replace(/^bun-v/, ''))
        .pipe(ProductVersionSchema),
    }),
  );

export async function newestBunVersion(
  fetch: SafeFetch,
  signal: AbortSignal,
): Promise<string> {
  const body = await download(fetch, LATEST, signal);
  const release = LatestReleaseSchema.safeParse(new TextDecoder().decode(body));
  if (release.success) return release.data.tag_name;
  throw new ProductReleaseError(
    'release-invalid',
    `Bun's newest release cannot be read: ${violation(release.error)}`,
  );
}

/** Bun's own name for the archive of this machine. */
function archiveName(machine: MachineFacts): string {
  const { os, arch, musl, baseline } = machine;
  const cpu = arch === 'arm64' ? 'aarch64' : arch;
  if ((os !== 'darwin' && os !== 'linux') || (cpu !== 'aarch64' && cpu !== 'x64'))
    throw new ProductReleaseError(
      'unsupported-machine',
      `Bun has no build for ${os}/${arch}`,
    );
  return `bun-${os}-${cpu}${musl ? '-musl' : ''}${baseline ? '-baseline' : ''}.zip`;
}

export async function readBunRelease(input: {
  readonly version: string;
  readonly machine: MachineFacts;
  readonly fetch: SafeFetch;
  readonly signal: AbortSignal;
}): Promise<BunRelease> {
  const name = archiveName(input.machine);
  const base = `${RELEASES}/bun-v${input.version}`;
  const sums = new TextDecoder().decode(
    await download(input.fetch, `${base}/SHASUMS256.txt`, input.signal),
  );
  const line = sums.split('\n').find((entry) => entry.trim().split(/\s+\*?/)[1] === name);
  const sha256 = line?.trim().split(/\s+/)[0]?.toLowerCase();
  if (sha256 === undefined || !/^[0-9a-f]{64}$/.test(sha256))
    throw new ProductReleaseError(
      'release-invalid',
      `Bun ${input.version} lists no ${name}`,
    );
  return { version: input.version, url: `${base}/${name}`, sha256 };
}

/** Folders of a system-wide Bun; a test gives its own. */
export interface SystemBunPaths {
  readonly root: string;
  readonly bin: string;
}
const SYSTEM_PATHS: SystemBunPaths = {
  root: '/usr/local/lib/bun',
  bin: '/usr/local/bin',
};

export function installBunScript(
  release: BunRelease,
  location: BunLocation,
  system: SystemBunPaths = SYSTEM_PATHS,
): string {
  const place =
    location === 'home'
      ? `put "$HOME/.bun/bin"
link bun "$HOME/.bun/bin/bunx"`
      : `put ${shellQuote(`${system.root}/bin`)}
link ${shellQuote(`${system.root}/bin/bun`)} ${shellQuote(`${system.bin}/bun`)}
link ${shellQuote(`${system.root}/bin/bun`)} ${shellQuote(`${system.bin}/bunx`)}
# A copy left in the home folder would be found before this one.
if [ -e "$HOME/.bun/bin/bun" ]; then
  link ${shellQuote(`${system.root}/bin/bun`)} "$HOME/.bun/bin/bun"
  link ${shellQuote(`${system.root}/bin/bun`)} "$HOME/.bun/bin/bunx"
fi`;
  return `set -eu
${MACHINE_PATH}
${MACHINE_SHA256}
${MACHINE_WORKDIR}
NEW="$WORK/none"
trap 'rm -rf "$WORK" "$NEW"' EXIT
# Rename over a file or a link, never into a folder that has its name.
swap() {
  if [ -d "$2" ] && [ ! -L "$2" ]; then echo "$2 is a folder; it is left alone" >&2; exit 2; fi
  if [ "$(uname -s)" = Linux ]; then mv -Tf "$1" "$2"; else mv -hf "$1" "$2"; fi
}
link() { mkdir -p "$(dirname "$2")"; ln -sfn "$1" "$2.new.$$"; swap "$2.new.$$" "$2"; }
put() {
  mkdir -p "$1"
  NEW="$1/.bun.new.$$"
  cp "$BUN" "$NEW"
  chmod 755 "$NEW"
  # Before anything is replaced: a build for another processor, or an empty file, fails here. It
  # runs from its own folder, because a temporary one may forbid running anything.
  if [ "$("$NEW" --version 2>/dev/null)" != ${shellQuote(release.version)} ]; then
    echo "Bun ${release.version} does not run on this machine" >&2; exit 2
  fi
  swap "$NEW" "$1/bun"
}
echo "Downloading ${release.url}"
curl -fsSL --connect-timeout 15 --max-time 600 --proto '=https' --proto-redir '=https' ${shellQuote(release.url)} -o "$WORK/bun.zip" || {
  echo "could not download Bun ${release.version}" >&2; exit 3; }
if [ "$(sha256 "$WORK/bun.zip")" != ${shellQuote(release.sha256)} ]; then
  echo "the archive of Bun ${release.version} does not match its checksum" >&2; exit 3
fi
mkdir "$WORK/bun"
if command -v unzip >/dev/null 2>&1; then unzip -q "$WORK/bun.zip" -d "$WORK/bun"
elif command -v bsdtar >/dev/null 2>&1; then bsdtar -xf "$WORK/bun.zip" -C "$WORK/bun"
elif command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$WORK/bun.zip" "$WORK/bun"
else echo "unpacking Bun needs unzip, bsdtar or python3" >&2; exit 2; fi
BUN="$(find "$WORK/bun" -type f -name bun | head -n1)"
[ -n "$BUN" ] || { echo "the archive of Bun ${release.version} has no bun in it" >&2; exit 1; }
${place}
echo "Installed Bun ${release.version}"
`;
}
