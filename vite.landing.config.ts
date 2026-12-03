import { defineConfig } from 'vite';
import { createDimonexViteConfig } from './vite.base.js';

export default defineConfig(() =>
  createDimonexViteConfig({
    target: 'landing',
    rootDir: 'apps/landing',
    outDir: 'dist/landing',
  })
);
