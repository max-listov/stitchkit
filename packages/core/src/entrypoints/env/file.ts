/**
 * `stitchkit/env/file` — an environment file read on the server by one strict
 * grammar, the same in Bun and Node, into what `load({ file })` takes, or its
 * text parsed by that grammar; and
 * `loadEnvForBundler`, the environment a bundler's config builds with.
 */
export {
  type EnvBundlerOptions,
  type EnvFileOptions,
  type EnvFileTextOptions,
  type EnvForBundler,
  loadEnvForBundler,
  parseEnvFileText,
  readEnvFile,
} from '../../env/file';
