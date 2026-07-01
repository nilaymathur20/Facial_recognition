import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import basicSsl from '@vitejs/plugin-basic-ssl'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), basicSsl()],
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
})
