import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@panelkeeper/protocol': src('./packages/protocol/src/index.ts'),
      '@panelkeeper/agent-core': src('./packages/agent-core/src/index.ts'),
      '@panelkeeper/detect': src('./packages/detect/src/index.ts'),
      homey: src('./homey-app/test/fake-homey.ts'),
      '@panelkeeper/simulator': src('./tools/simulator/src/index.ts'),
    },
  },
  test: {
    include: [
      'packages/*/test/**/*.test.ts',
      'tools/*/test/**/*.test.ts',
      'controller/test/**/*.test.ts',
      'agent-linux/test/**/*.test.ts',
      'homey-app/test/**/*.test.ts',
      'website/test/**/*.test.ts',
    ],
  },
});
