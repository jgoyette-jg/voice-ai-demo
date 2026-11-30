import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // The repo's .env, of which the browser gets only DESCOPE_PROJECT_ID (public) and VITE_* names.
  envDir: '../..',
  envPrefix: ['VITE_', 'DESCOPE_PROJECT_ID'],
  server: {
    host: '127.0.0.1',
    port: 5173,
    // The browser talks only to the API; it never sees LiveKit credentials, only a per-call token.
    // /admin carries the operations routes (health, preflight, workers), behind ADMIN_TOKEN on the API.
    proxy: { '/api': 'http://127.0.0.1:8787', '/admin': 'http://127.0.0.1:8787' },
  },
});
