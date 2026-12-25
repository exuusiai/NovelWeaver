import { defineConfig } from 'vitest/config'

export default defineConfig({
  envDir: false,
  esbuild: { jsx: 'automatic' },
  test: {
    include: ['test/**/*.{test,spec}.{ts,tsx}', 'eval/**/*.{test,spec}.{ts,tsx}'],
    setupFiles: ['./test/offline-setup.ts'],
  },
})
