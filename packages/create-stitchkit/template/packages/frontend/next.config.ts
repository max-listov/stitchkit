import path from 'node:path';
import type { NextConfig } from 'next';
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants';
import createNextIntlPlugin from 'next-intl/plugin';
import { loadEnvForBundler, readEnvFile } from 'stitchkit/env/file';
import { webEnv } from './src/env-definition';

// Checks the web role's variables and hands the Next process the root `.env`'s
// declared values: Next reads only its own package's files.
const { define } = loadEnvForBundler(webEnv, {
  file: readEnvFile(path.resolve(import.meta.dirname, '../../.env')),
});

const config: NextConfig = {
  // `next dev` would write both into an AGENTS.md here, and a build made before that
  // would no longer match its source. The guide for agents is the root AGENTS.md.
  agentRules: false,
  experimental: { agentUpgrade: false },
  compiler: { define },
  reactStrictMode: true,
  reactCompiler: true,
  turbopack: {
    root: path.resolve(import.meta.dirname, '../..'),
  },
  // Development only, and deliberately not derived from a public address:
  // reading one here would pull a value of the place into the build.
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  images: { remotePatterns: [] },
};

/**
 * A `page.dev.tsx` exists for the development server alone, so what it imports
 * is absent from a production build rather than guarded inside it.
 */
export default function nextConfig(phase: string): NextConfig {
  const pageExtensions =
    phase === PHASE_DEVELOPMENT_SERVER ? ['dev.tsx', 'tsx', 'ts'] : ['tsx', 'ts'];
  return createNextIntlPlugin()({ ...config, pageExtensions });
}
