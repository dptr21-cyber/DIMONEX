import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  const extraHosts = (process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  let appUrlHost: string | null = null;
  try {
    if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
      appUrlHost = new URL(process.env.APP_URL).hostname;
    }
  } catch {}

  const allowedHosts: true | string[] = extraHosts.includes('*')
    ? true
    : Array.from(
        new Set([
          'localhost',
          '127.0.0.1',
          'terminal9x.fun',
          '.terminal9x.fun',
          '.run.app',
          ...(appUrlHost ? [appUrlHost] : []),
          ...extraHosts,
        ])
      );

  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(process.cwd(), '.'),
      },
    },
    server: {
      allowedHosts,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
