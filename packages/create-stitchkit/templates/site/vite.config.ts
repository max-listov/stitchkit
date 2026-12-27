import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';
import { readyPages } from './scripts/ready-pages.ts';

export default defineConfig(({ mode }) => {
  const { PORT, BIND_HOST } = loadEnv(mode, import.meta.dirname, ['PORT', 'BIND_HOST']);
  // Whoever starts the site may name its port; by itself it takes the next free one.
  const port = PORT ? { port: Number(PORT), strictPort: true } : {};
  const server = { host: BIND_HOST || '127.0.0.1', ...port };
  return {
    plugins: [react(), tailwind(), readyPages()],
    server,
    preview: server,
  };
});
