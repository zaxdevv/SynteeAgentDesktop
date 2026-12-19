// Flat config (ESLint 9+) — TypeScript + React. Заменяет стейл .eslintrc.cjs
// (был скопирован из Vue-шаблона electron-vite, никогда не подключался к
// проекту — здесь React/Electron, не Vue).
import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'

export default tseslint.config(
  {
    ignores: ['out/**', 'dist/**', 'node_modules/**', '*.config.js', '*.config.ts', '*.config.cjs'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/renderer/**/*.{ts,tsx}', 'frontend-admin/src/**/*.{ts,tsx}'],
    plugins: { react, 'react-hooks': reactHooks },
    languageOptions: {
      globals: { ...globals.browser },
    },
    rules: {
      ...react.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off',
    },
    settings: { react: { version: 'detect' } },
  },
  {
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts', 'src/core/**/*.ts'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // These modules are loaded lazily in Electron's packaged V8 bytecode or
      // worker threads, where a native import() cannot replace require().
      '@typescript-eslint/no-require-imports': ['error', { allow: [
        '^(?:node:)?(?:fs|path|https?|url|os)$', '^electron$',
        '^@vscode/ripgrep$', '^@huggingface/transformers$', '^better-sqlite3$', '^uuid$',
        '^\\.\\./core/tokens/usageTracker$', '^\\.\\./managers/NotificationManager$',
      ] }],
    },
  },
  {
    files: ['scripts/**/*.{js,cjs,mjs,ts,tsx}', 'tests/**/*.{js,cjs,mjs}', 'resources/builtin-plugins/**/dist/**/*.js', 'resources/builtin-plugins/**/test/**/*.js'],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // Older fixtures also declare their runtime globals with /* global */.
      // Continue checking duplicate declarations without counting that same
      // environment declaration twice.
      'no-redeclare': ['error', { builtinGlobals: false }],
    },
  },
  {
    // Plugin entrypoints and native Node tests use CommonJS by contract.
    files: ['**/*.cjs', 'resources/builtin-plugins/**/dist/**/*.js', 'resources/builtin-plugins/**/test/**/*.js'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: ['resources/builtin-plugins/**/ui/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: { ...globals.browser, OT: 'readonly' },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'off',
      'no-empty': ['warn', { allowEmptyCatch: true }],
    },
  },
)
