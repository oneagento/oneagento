import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  // Relative, so the same pages work under the agent's /ui/ and at the top of any other site.
  base: './',
  plugins: [tailwindcss(), react()],
  // licenses.json names what the pages are made of; a release checks it and adds it to its list of parts.
  build: { outDir: '../pages', emptyOutDir: true, chunkSizeWarningLimit: 800, license: { fileName: 'licenses.json' } },
});
