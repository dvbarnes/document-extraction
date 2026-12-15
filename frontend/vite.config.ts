/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  return {
    plugins: [react()],
    server: {
      port: 5173,
      strictPort: true,
      // Lets reviewers open the forwarded port in GitHub Codespaces.
      allowedHosts: ['.app.github.dev'],
      proxy: {
        '/api': env.VITE_API_PROXY_TARGET ?? 'http://localhost:8000',
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test-setup.ts'],
    },
  }
})
