import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
const web = import.meta.dirname;
// Reuse the production screens, substituting only their transport and static routing.
export default defineConfig({
  root: resolve(web, 'demo'), base: './', publicDir: resolve(web, 'public'),
  plugins: [{ name: 'sample-only', enforce: 'pre', resolveId(source, importer) {
    if (!importer || !source.startsWith('.')) return;
    const target = resolve(importer.slice(0, importer.lastIndexOf('/')), source).replace(/\.(tsx?|jsx?)$/, '');
    if (target === resolve(web, 'src/api')) return resolve(web, '../src/app/demo.ts');
    if (target === resolve(web, 'src/router')) return resolve(web, 'demo/router.tsx');
  } }, react()],
  build: { outDir: resolve(web, '../site/demo'), emptyOutDir: true },
});
