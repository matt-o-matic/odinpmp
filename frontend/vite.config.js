import { randomUUID } from 'node:crypto'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// Each production build gets an id, baked into the app (__ODIN_BUILD__) and written to
// /app/version.json. An open tab compares the two and offers a refresh when a newer build is
// live (src/lib/app/app-status.js).
const BUILD_ID = process.env.ODIN_BUILD_ID || `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${randomUUID().slice(0, 8)}`

function odinVersionFile() {
  return {
    apply: 'build',
    generateBundle() {
      this.emitFile({ fileName: 'version.json', source: `${JSON.stringify({ build: BUILD_ID })}\n`, type: 'asset' })
    },
    name: 'odin-version-file',
  }
}

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  base: '/app/',
  // Keep each parser next to the WASM asset it loads in development.
  optimizeDeps: { exclude: ['@silurus/ooxml'] },
  define: { __ODIN_BUILD__: JSON.stringify(command === 'build' ? BUILD_ID : 'dev') },
  plugins: [vue(), odinVersionFile()],
}))
