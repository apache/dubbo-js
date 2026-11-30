import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const prefix = '/rpc'
const proxy = {
  [prefix]: {
    target: process.env.DUBBO_HTTP_ORIGIN ?? 'http://127.0.0.1:8080',
    rewrite: (path: string) => path.slice(prefix.length),
  },
}

export default defineConfig({
  plugins: [react()],
  server: { proxy },
  preview: { proxy },
})
