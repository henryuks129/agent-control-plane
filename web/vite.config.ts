// The acp web app. In development Vite serves it and passes /api to acp's
// own server (`acp ui`, port 4317); built, acp's server serves web/dist.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const server = process.env.ACP_UI_URL ?? 'http://127.0.0.1:4317';

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  server: { port: 5173, strictPort: true, proxy: { '/api': { target: server, changeOrigin: false } } },
  build: { outDir: 'dist', emptyOutDir: true },
});
