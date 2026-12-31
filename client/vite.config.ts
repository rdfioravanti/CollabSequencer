import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev: Vite serves the client on 5173 and proxies WS + snapshot redirects to
// the Node server on 8080, so the browser only ever talks to one origin.
// NOTE: proxy keys match by prefix, so the snapshot route must NOT be a prefix
// of any client source path (e.g. '/s' would swallow '/src/...'). That's why
// snapshots live at '/snapshot/:id', not '/s/:id'.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/ws': { target: 'http://localhost:8080', ws: true },
      '/snapshot': { target: 'http://localhost:8080' },
    },
  },
});