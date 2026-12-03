import { defineConfig } from 'vite';
import { createDimonexViteConfig } from './vite.base.js';

export default defineConfig(() =>
  createDimonexViteConfig({
    target: 'console',
    rootDir: 'apps/console',
    outDir: 'dist/console',
  })
);
