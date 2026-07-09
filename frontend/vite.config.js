import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { fileURLToPath, URL } from 'node:url'

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [react(), basicSsl()],
  build: {
    sourcemap: false,
    rollupOptions: {
      input: mode === 'user'
        ? { user: fileURLToPath(new URL('./user.html', import.meta.url)) }
        : mode === 'admin'
          ? { admin: fileURLToPath(new URL('./index.html', import.meta.url)) }
          : {
              admin: fileURLToPath(new URL('./index.html', import.meta.url)),
              user: fileURLToPath(new URL('./user.html', import.meta.url)),
            },
    },
  },
  server: {
    host: '0.0.0.0',   // bind to all interfaces — exposes on LAN (192.168.10.39)
    port: 5173,
    proxy: {
      // Proxy all /api and /faces requests to the FastAPI backend
      '/api': {
        target: 'http://192.168.10.39:8000',
        changeOrigin: true,
        ws: true, // enable websocket proxy
      },
      '/faces': {
        target: 'http://192.168.10.39:8000',
        changeOrigin: true,
      },
    },
  },
}))
