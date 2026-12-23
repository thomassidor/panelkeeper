// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.homeybuild/**',
      '**/coverage/**',
      'website/_site/**',
      'packages/protocol/schemas/**',
      'agent-android/**/build/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['vitest.config.ts'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  { files: ['**/*.js'], extends: [tseslint.configs.disableTypeChecked] },
  {
    // The admin UI's, the website's and the widget screenshots' scripts run in the browser, unbundled.
    files: ['controller/src/ui/static/**/*.js', 'website/*.js', 'homey-app/artwork/*.js'],
    languageOptions: {
      sourceType: 'module',
      globals: Object.fromEntries(
        [
          'document',
          'window',
          'location',
          'history',
          'navigator',
          'fetch',
          'EventSource',
          'WebSocket',
          'localStorage',
          'Element',
          'confirm',
          'prompt',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
          'crypto',
          'TextEncoder',
          'btoa',
          'Intl',
          'URL',
          'Blob',
          'Path2D',
          'Event',
          'ResizeObserver',
          'getComputedStyle',
          'requestAnimationFrame',
        ].map((g) => [g, 'readonly']),
      ),
    },
  },
  prettier,
);
