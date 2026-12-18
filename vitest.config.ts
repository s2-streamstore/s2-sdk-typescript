import { loadEnv } from 'vite'
import { configDefaults, defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))

export default defineConfig(({ mode }) => ({
  resolve: {
    alias: {
      '@s2-dev/streamstore': resolve(
        __dirname,
        'packages/streamstore/src/index.ts',
      ),
      '@s2-dev/resumable-stream/tanstack-ai': resolve(
        __dirname,
        'packages/resumable-stream/src/tanstack-ai/index.ts',
      ),
      '@s2-dev/resumable-stream/anthropic': resolve(
        __dirname,
        'packages/resumable-stream/src/anthropic/index.ts',
      ),
      '@s2-dev/resumable-stream/aisdk': resolve(
        __dirname,
        'packages/resumable-stream/src/aisdk/index.ts',
      ),
      '@s2-dev/resumable-stream': resolve(
        __dirname,
        'packages/resumable-stream/src/index.ts',
      ),
    },
  },
  test: {
    env: loadEnv(mode, process.cwd(), ''),
    setupFiles: [resolve(__dirname, 'packages/streamstore/src/tests/setup.ts')],
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          exclude: [...configDefaults.exclude, '**/*.e2e.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'e2e',
          include: ['**/*.e2e.test.ts'],
          // The e2e files share one S2 account and its rate limits, and some
          // assert on timing, so they run one at a time after the unit tests.
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
}))
