import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/v1': {
        target: process.env.VITE_MNEMOSYNE_API_URL || process.env.VITE_MNEMOSINE_API_URL || 'http://localhost:3000',
        changeOrigin: true,
      },
      '/public/v1': {
        target: process.env.VITE_MNEMOSYNE_API_URL || process.env.VITE_MNEMOSINE_API_URL || 'http://localhost:3000',
        changeOrigin: true,
      },
      '/auth': {
        target: process.env.VITE_MNEMOSYNE_GATEWAY_URL || process.env.VITE_MNEMOSINE_GATEWAY_URL || 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
});
