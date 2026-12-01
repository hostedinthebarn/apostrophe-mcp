const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: [ 'node_modules/', 'coverage/' ] },
  js.configs.recommended,
  {
    files: [ '**/*.js' ],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: { ...globals.node } },
    rules: {
      semi: [ 'error', 'always' ],
      quotes: [ 'error', 'single', { avoidEscape: true } ],
      indent: [ 'error', 2, { SwitchCase: 1 } ],
      'comma-dangle': [ 'error', 'never' ],
      'no-var': 'error',
      'prefer-const': 'error',
      eqeqeq: [ 'error', 'always', { null: 'ignore' } ],
      'no-unused-vars': [ 'error', { argsIgnorePattern: '^_' } ]
    }
  },
  {
    files: [ '**/*.mjs' ],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node } }
  }
];
