/**
 * The bash an installation runs on the machine: a read of one product, and one run of a verified
 * installer. Both carry everything they need, so nothing but bash and the usual tools has to be
 * there, and both work with the bash 3.2 of macOS.
 */
import { shellQuote } from '../internal/shell-quote';
import { type ProductDescription, productCommand } from './description';
import type { SealedRelease } from './sealed-release';

/** How long one command of the product may take to answer. */
const ANSWER_SECONDS = 5;
const VERSION_MAX_BYTES = 2_048;
const BRIEF_MAX_BYTES = 65_536;
/** More than the longest answers of one command take once they are encoded. */
export const COMMAND_ANSWER_CHARACTERS = 128 * 1024;

/** Where installers put commands, before whatever `PATH` the caller has. */
export const MACHINE_PATH =
  'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/opt/homebrew/bin:$PATH:/usr/bin:/bin:/usr/sbin:/sbin"';

/** `decode < base64`: macOS spelled the flag `-D` for years. */
const DECODE = `if printf 'YQ==' | base64 -d >/dev/null 2>&1; then DECODE=-d; else DECODE=-D; fi
decode() { base64 "$DECODE"; }`;

/** `sha256 <file>`, with whichever tool the machine has. */
export const MACHINE_SHA256 = `sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}`;

/** A private folder that is gone when the script ends, however it ends. */
export const MACHINE_WORKDIR = `WORK="$(mktemp -d "\${TMPDIR:-/tmp}/product-install-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
chmod 700 "$WORK"`;

/** A path the shell expands itself: only a leading `~/` means the home folder. */
function commandWord(command: string): string {
  return command.startsWith('~/')
    ? `"$HOME"/${shellQuote(command.slice(2))}`
    : shellQuote(command);
}

/** The command of the system the script finds itself on. */
function commandOfSystem(command: ProductDescription['command']): string {
  const darwin = commandWord(productCommand({ command }, 'darwin'));
  const linux = commandWord(productCommand({ command }, 'linux'));
  return darwin === linux ? darwin : `"$(of_system ${darwin} ${linux})"`;
}

/** One command to read. */
export interface CommandToRead {
  readonly id: string;
  readonly command: ProductDescription['command'];
  /** Ask `status --brief --json` too; a runtime has no such command. */
  readonly brief: boolean;
}

/**
 * Read the machine and any number of its commands in one run: `<marker> <field> <base64>` per
 * line, a command's fields as `<id>.<field>`, `<marker> end` last. Commands are asked side by
 * side, so one that hangs costs its own time once. Every other line of the output belongs to
 * somebody's shell profile and is skipped by the reader.
 */
export function readScript(marker: string, commands: readonly CommandToRead[]): string {
  const reads = commands.map(
    ({ id, command, brief }) =>
      `( read_command ${id} ${brief ? 'brief' : 'plain'} ${commandOfSystem(command)} ) >"$WORK/${id}.fields" &\n`,
  );
  const answers = commands.map(({ id }) => `cat "$WORK/${id}.fields"\n`);
  return `set -u
${MACHINE_PATH}
MARK=${shellQuote(marker)}
${MACHINE_WORKDIR}
emit() { printf '%s %s %s\\n' "$MARK" "$1" "$(printf '%s' "$2" | base64 | tr -d '\\n')"; }
# The answer of one command, bounded in time and size; 137 when it had to be killed.
answer() {
  name="$1"; limit="$2"; shift 2
  "$@" >"$WORK/$name.out" 2>/dev/null </dev/null &
  pid=$!
  ( tick=0
    while [ "$tick" -lt ${ANSWER_SECONDS * 10} ]; do
      sleep 0.1; kill -0 "$pid" 2>/dev/null || exit 0; tick=$((tick + 1))
    done
    kill -9 "$pid" ) >/dev/null 2>&1 &
  watch=$!
  wait "$pid" 2>/dev/null; code=$?
  # It ends by itself within a tick. Left behind, it would be an orphan that a container without an
  # init never collects, and every read would wait for it.
  wait "$watch" 2>/dev/null
  emit "$name-code" "$code"
  emit "$name-out" "$(head -c "$limit" "$WORK/$name.out")"
}
of_system() { if [ "$(uname -s)" = Darwin ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }
read_command() {
  FOUND="$(command -v "$3" 2>/dev/null)"
  if [ -z "$FOUND" ]; then emit "$1.absent" yes; return; fi
  emit "$1.found" "$FOUND"
  answer "$1.version" ${VERSION_MAX_BYTES} "$FOUND" --version
  if [ "$2" = brief ]; then answer "$1.brief" ${BRIEF_MAX_BYTES} "$FOUND" status --brief --json; fi
}
emit os "$(uname -s)"
emit arch "$(uname -m)"
if [ "$(uname -s)" = Linux ]; then
  if ls /lib/ld-musl-* >/dev/null 2>&1; then emit libc musl; fi
  if [ "$(uname -m)" = x86_64 ] && ! grep -qm1 avx2 /proc/cpuinfo 2>/dev/null; then emit cpu baseline; fi
elif [ "$(uname -s)" = Darwin ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
  emit arch arm64
fi
${reads.join('')}wait
${answers.join('')}printf '%s end\\n' "$MARK"
`;
}

/** The fields {@link readScript} printed, or `null` when it did not reach its end. */
export function parseReadOutput(
  marker: string,
  stdout: string,
): Map<string, string> | null {
  const fields = new Map<string, string>();
  let ended = false;
  for (const line of stdout.split('\n')) {
    const [mark, field, value] = line.split(' ');
    if (mark !== marker || field === undefined) continue;
    if (field === 'end') ended = true;
    else fields.set(field, Buffer.from(value ?? '', 'base64').toString('utf8'));
  }
  return ended ? fields : null;
}

/** `file` of the work folder with these bytes, as a here-document. */
function embeddedFile(file: string, bytes: Uint8Array): string {
  const lines = Buffer.from(bytes)
    .toString('base64')
    .replace(/.{76}(?=.)/g, '$&\n');
  return `decode <<'EMBEDDED' >"$WORK/${file}"\n${lines}\nEMBEDDED`;
}

/**
 * Run the installer that was verified here. It is checked once more after the way to the machine,
 * and gets the key its release was verified with, so it proves what it downloads the same way.
 */
export function installScript(input: {
  readonly release: SealedRelease;
  readonly installerSha256: string;
  /** The folder with the release on the machine; without it the installer downloads the release. */
  readonly folder?: string;
}): string {
  const { release, folder } = input;
  const from = folder === undefined ? '' : ` --from ${shellQuote(folder)}`;
  return `set -eu
${MACHINE_PATH}
${DECODE}
${MACHINE_SHA256}
${MACHINE_WORKDIR}
${embeddedFile('install.sh', release.installer)}
${embeddedFile('release.pem', new TextEncoder().encode(`${release.publicKey.trim()}\n`))}
if [ "$(sha256 "$WORK/install.sh")" != ${shellQuote(input.installerSha256)} ]; then
  echo "the installer was damaged on the way to this machine" >&2; exit 3
fi
bash "$WORK/install.sh" --version ${shellQuote(release.manifest.version)} --pubkey "$WORK/release.pem" --no-install-bun --json${from} </dev/null
`;
}
