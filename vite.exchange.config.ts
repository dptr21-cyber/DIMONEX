import { defineConfig } from 'vite';
import { createDimonexViteConfig } from './vite.base.js';

export default defineConfig(() =>
  createDimonexViteConfig({
    target: 'exchange',
    rootDir: 'apps/exchange',
    outDir: 'dist/exchange',
  })
);
