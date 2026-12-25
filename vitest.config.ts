import { defineConfig } from 'vitest/config'
export default defineConfig({ envDir: false, esbuild: { jsx: 'automatic' }, test: { setupFiles: ['./test/offline-setup.ts'] } })
