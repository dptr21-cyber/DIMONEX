import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import type { UserConfig } from 'vite';

export type DimonexViteTarget = 'landing' | 'exchange' | 'console';

export interface CreateDimonexViteConfigOptions {
  target?: DimonexViteTarget;
  rootDir?: string;
  outDir?: string;
}

export function resolveAllowedHosts(): true | string[] {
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

  if (extraHosts.includes('*')) return true;

  return Array.from(
    new Set([
      'localhost',
      '127.0.0.1',
      'dimonex.fun',
      '.dimonex.fun',
      'terminal9x.fun',
      '.terminal9x.fun',
      '.run.app',
      ...(appUrlHost ? [appUrlHost] : []),
      ...extraHosts,
    ])
  );
}

export function createDimonexViteConfig(options: CreateDimonexViteConfigOptions = {}): UserConfig {
  const workspaceRoot = process.cwd();
  const rootPath = options.rootDir
    ? path.resolve(workspaceRoot, options.rootDir)
    : workspaceRoot;
  const outPath = options.outDir
    ? path.resolve(workspaceRoot, options.outDir)
    : path.resolve(workspaceRoot, 'dist');

  return {
    root: rootPath,
    envDir: workspaceRoot,
    publicDir: path.resolve(workspaceRoot, 'public'),
    plugins: [react(), tailwindcss()],
    define: options.target
      ? {
          'import.meta.env.VITE_APP_TARGET': JSON.stringify(options.target),
        }
      : undefined,
    resolve: {
      alias: {
        '@': workspaceRoot,
      },
    },
    build: {
      outDir: outPath,
      emptyOutDir: Boolean(options.target),
    },
    server: {
      allowedHosts: resolveAllowedHosts(),
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
}
