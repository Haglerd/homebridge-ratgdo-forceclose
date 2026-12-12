'use strict';

// Minimal lint: catches code that can never run or is never used, and
// names that are not defined. Style is not checked.
const nodeGlobals = {
  Buffer: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  __dirname: 'readonly',
  clearTimeout: 'readonly',
  console: 'readonly',
  global: 'readonly',
  process: 'readonly',
  setImmediate: 'readonly',
  setTimeout: 'readonly',
};

module.exports = [
  {
    files: ['index.js', 'eslint.config.js', 'tests/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: nodeGlobals,
    },
    rules: {
      'no-undef': 'error',
      'no-unreachable': 'error',
      // Unused function arguments and unused catch bindings are allowed:
      // handlers keep their full signature, and `catch (e) { /* ignore */ }`
      // is used on purpose around HomeKit updates.
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
    },
  },
];
