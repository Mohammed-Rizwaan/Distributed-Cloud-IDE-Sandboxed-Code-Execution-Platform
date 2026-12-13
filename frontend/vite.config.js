import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  envDir: '..',
  plugins: [react()],
  resolve: {
    alias: {
      // monaco-editor@0.58.0 exports "./*.js" -> "./esm/vs/*.js", which breaks y-monaco's
      // direct import of "monaco-editor/esm/vs/editor/editor.api.js".
      // Aliasing directly to the file guarantees a single shared npm monaco-editor instance.
      'monaco-editor/esm/vs/editor/editor.api.js': path.resolve(
        __dirname,
        'node_modules/monaco-editor/esm/vs/editor/editor.api.js'
      ),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:4000',
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
