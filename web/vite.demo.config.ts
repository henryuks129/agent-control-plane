import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
const web = import.meta.dirname;
// Reuse the production screens, substituting only their transport and static routing.
export default defineConfig(({ mode }) => ({
  root: resolve(web, 'demo'), base: './', publicDir: resolve(web, 'public'),
  // Sandboxed previews cannot access the landing page's storage.
  define: { localStorage: 'globalThis.acpPreviewStorage' },
  plugins: [{ name: 'preview-storage', transformIndexHtml(html) {
    return html.replace('type="module" crossorigin', 'defer').replace('rel="stylesheet" crossorigin', 'rel="stylesheet"');
  } }, { name: 'sample-only', enforce: 'pre', resolveId(source, importer) {
    if (!importer || !source.startsWith('.')) return;
    const target = resolve(importer.slice(0, importer.lastIndexOf('/')), source).replace(/\.(tsx?|jsx?)$/, '');
    if (target === resolve(web, 'src/api')) return resolve(web, '../src/app/demo.ts');
    if (target === resolve(web, 'src/router')) return resolve(web, 'demo/router.tsx');
  } }, react()],
  build: {
    modulePreload: false,
    rollupOptions: { output: {
      format: 'iife', entryFileNames: mode === 'landing' ? 'assets/preview.js' : 'assets/preview-[hash].js',
      codeSplitting: false,
      banner: 'globalThis.acpPreviewStorage = (() => { const data = new Map(); return { getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,v), removeItem: k => data.delete(k) }; })();',
    } },
    outDir: resolve(web, '../site/demo'), emptyOutDir: true },
}));
