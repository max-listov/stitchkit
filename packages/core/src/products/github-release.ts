/**
 * The files of a release on GitHub, and which release is the newest. Asked without an account
 * first. A private repository answers that with 404, and then `gh` is asked, if the person has
 * signed in with it. Neither answer is trusted: the signature of the release is what counts.
 */
import { z } from 'zod';
import { ownAccountHome } from '../internal/account-home';
import { messageOf } from '../internal/error-message';
import type { SafeFetch } from '../internal/safe-fetch';
import { versionOrder } from '../internal/version-order';
import { runNativeCommand } from '../process/command';
import { serviceSearchPath } from '../process/service-search-path';
import type { ProductDescription } from './description';
import { violation } from './reason';
import { PRODUCT_RELEASE_FILES, ProductVersionSchema } from './release';
import {
  download,
  jsonAnswer,
  MAX_RELEASE_TEXT_BYTES,
  ProductReleaseError,
} from './release-download';

const GH_TIMEOUT_MS = 60_000;
const LAST_WORDS = 500;
/** Not found, or not for somebody without an account, or too many questions from this address. */
const ASK_WITH_ACCOUNT: readonly (number | undefined)[] = [401, 403, 404, 429];

interface GitHubQuestion {
  readonly product: ProductDescription;
  readonly fetch: SafeFetch;
  /** The program that has the account of the person; `false`: there is none to ask. */
  readonly gh: string | false;
  readonly signal: AbortSignal;
}

/** What `gh` answers, or a refusal with its last words. */
async function askWithAccount(
  executable: string,
  args: string[],
  signal: AbortSignal,
): Promise<Uint8Array> {
  const { stdout, stderr, exitCode } = await runNativeCommand({
    executable,
    args,
    env: {
      ...process.env,
      // A service has the folders of the system alone, and `gh` is where a person installs programs.
      PATH: [process.env.PATH, serviceSearchPath({ homeDirectory: ownAccountHome() })]
        .filter(Boolean)
        .join(':'),
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      NO_COLOR: '1',
    },
    capture: true,
    maxOutputBytes: MAX_RELEASE_TEXT_BYTES,
    timeoutMs: GH_TIMEOUT_MS,
    rights: 'own',
    signal,
  });
  if (exitCode === 0) return stdout;
  throw new Error(
    new TextDecoder().decode(stderr).trim().slice(-LAST_WORDS) ||
      `gh ended with ${exitCode}`,
  );
}

/** Ask GitHub without an account, and with the one of `gh` where that was refused. */
async function ask(
  { product, fetch, gh, signal }: GitHubQuestion,
  url: string,
  args: string[],
): Promise<{ bytes: Uint8Array; by: 'web' | 'gh' }> {
  try {
    return { bytes: await download(fetch, url, signal), by: 'web' };
  } catch (error) {
    if (
      gh === false ||
      !(error instanceof ProductReleaseError) ||
      !ASK_WITH_ACCOUNT.includes(error.status)
    )
      throw error;
    try {
      return { bytes: await askWithAccount(gh, args, signal), by: 'gh' };
    } catch (cause) {
      signal.throwIfAborted();
      throw new ProductReleaseError(
        'release-unavailable',
        `${error.message}. There is no such release, or ${product.repository} is private and gh cannot read it here (gh auth login): ${messageOf(cause)}`,
        { cause, status: error.status },
      );
    }
  }
}

const tagOf = ({ tagPrefix = 'v' }: ProductDescription, version: string) =>
  `${tagPrefix}${version}`;

/**
 * Why a file of a release was not answered. A release that is there without it was published for
 * another installer, and neither an account nor a second try helps with that.
 */
async function withoutFile(
  question: GitHubQuestion,
  { release, name }: { readonly release: string; readonly name: string },
  error: unknown,
): Promise<unknown> {
  if (!(error instanceof ProductReleaseError) || !ASK_WITH_ACCOUNT.includes(error.status))
    return error;
  const { repository } = question.product;
  const path = `repos/${repository}/releases/${release}`;
  try {
    await ask(question, `https://api.github.com/${path}`, ['api', path]);
  } catch {
    question.signal.throwIfAborted();
    return error;
  }
  return new ProductReleaseError(
    'release-unavailable',
    `${repository} has this release (${release}), but it has no ${name}, so it was not made for this installer`,
    { cause: error, status: 404 },
  );
}

/** One file of the release of `version`. */
export async function releaseFile(
  question: GitHubQuestion,
  version: string,
  name: string,
): Promise<Uint8Array> {
  const { repository } = question.product;
  const tag = tagOf(question.product, version);
  const url = `https://github.com/${repository}/releases/download/${tag}/${name}`;
  const { bytes } = await ask(question, url, [
    'release',
    'download',
    tag,
    '--repo',
    repository,
    '--pattern',
    name,
    '--output',
    '-',
  ]).catch(async (error: unknown) => {
    throw await withoutFile(question, { release: `tags/${tag}`, name }, error);
  });
  return bytes;
}

/** The versions of the tags that start as those of the product do, newest first, without trial versions. */
function versionsOf(
  product: ProductDescription,
  refs: readonly string[],
): readonly [string, ...string[]] {
  const start = `refs/tags/${tagOf(product, '')}`;
  const versions = refs.flatMap((ref) => {
    if (!ref.startsWith(start)) return [];
    const version = ProductVersionSchema.safeParse(ref.slice(start.length));
    return version.success && !version.data.includes('-') ? [version.data] : [];
  });
  const [newest, ...older] = versions.sort(versionOrder).reverse();
  if (newest !== undefined) return [newest, ...older];
  throw new ProductReleaseError(
    'release-unavailable',
    `${product.repository} has no release tagged ${tagOf(product, '<version>')}`,
  );
}

/** How many of the newest tags are looked at for one that has a release. */
const TAGS_LOOKED_AT = 5;

/**
 * The first of `versions` that has a release. A publication sends its tag first and opens the
 * release last, so while it runs, or after it broke off, the newest tag has none.
 */
async function firstReleased(
  question: GitHubQuestion,
  versions: readonly string[],
): Promise<string> {
  const looked = versions.slice(0, TAGS_LOOKED_AT);
  let refused: ProductReleaseError | undefined;
  for (const version of looked) {
    try {
      await releaseFile(question, version, PRODUCT_RELEASE_FILES.sums);
      return version;
    } catch (error) {
      if (!(error instanceof ProductReleaseError) || error.status !== 404) throw error;
      refused ??= error;
    }
  }
  const tags = looked.map((version) => tagOf(question.product, version)).join(', ');
  throw new ProductReleaseError(
    'release-unavailable',
    `no release of ${question.product.repository} is open for ${tags}: ${messageOf(refused)}`,
    { cause: refused, status: 404 },
  );
}

const MatchingRefsSchema = jsonAnswer(z.array(z.object({ ref: z.string() })));

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/**
 * The newest version on GitHub. `v<version>` is the release GitHub calls the latest. A product with
 * a `tagPrefix` of its own shares the repository, the latest there is another product, and its
 * newest release is that of the highest tag that has one.
 */
export async function newestRelease(
  question: GitHubQuestion,
  versionOfManifest: (bytes: Uint8Array) => string,
): Promise<string> {
  const { product } = question;
  const { repository, tagPrefix } = product;
  if (tagPrefix === undefined) {
    const { bytes, by } = await ask(
      question,
      `https://github.com/${repository}/releases/latest/download/${PRODUCT_RELEASE_FILES.manifest}`,
      ['release', 'view', '--repo', repository, '--json', 'tagName', '--jq', '.tagName'],
    ).catch(async (error: unknown) => {
      const file = { release: 'latest', name: PRODUCT_RELEASE_FILES.manifest };
      throw await withoutFile(question, file, error);
    });
    return by === 'web'
      ? versionOfManifest(bytes)
      : versionsOf(product, [`refs/tags/${text(bytes).trim()}`])[0];
  }
  const path = `repos/${repository}/git/matching-refs/tags/${tagPrefix}`;
  const { bytes, by } = await ask(question, `https://api.github.com/${path}`, [
    'api',
    path,
    '--jq',
    '.[].ref',
  ]);
  if (by === 'gh')
    return firstReleased(question, versionsOf(product, text(bytes).split('\n')));
  const refs = MatchingRefsSchema.safeParse(bytes);
  if (refs.success)
    return firstReleased(
      question,
      versionsOf(
        product,
        refs.data.map(({ ref }) => ref),
      ),
    );
  throw new ProductReleaseError(
    'release-invalid',
    `the tags of ${repository} cannot be read: ${violation(refs.error)}`,
  );
}
