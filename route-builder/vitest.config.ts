import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      globalSetup: ['./server/test-helpers/vitestSpendGlobalSetup.ts'],
      setupFiles: ['./server/test-helpers/vitestSpendIsolation.ts'],
    },
  })
);
