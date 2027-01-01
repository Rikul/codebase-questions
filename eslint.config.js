// ESLint flat config: TypeScript rules everywhere, React hooks rules for the web app.
// Formatting is Prettier's job; eslint-config-prettier turns off the rules that would conflict.
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/dist/', '**/node_modules/', 'data/', 'server/data/', 'server/test/fixtures/', 'coverage/', '.claude/', '.repowise/'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2023, sourceType: 'module' },
    rules: {
      // Database rows, parser nodes and SARIF are untyped at the boundary; `any` is used on purpose there.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      // `cond && fn()` and comma sequences (`a.push(x), b.push(y)`) are used as statements on purpose.
      '@typescript-eslint/no-unused-expressions': 'off',
    },
  },
  {
    files: ['server/**/*.ts', 'shared/**/*.ts', '*.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['web/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    // The classic hooks rules. The React Compiler rules in the plugin's presets assume the compiler, which this app does not use.
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  prettier,
);
