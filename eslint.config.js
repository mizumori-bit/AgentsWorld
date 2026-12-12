// ESLint flat config.
//
// Besides the usual typed linting, this file implements the "determinism
// fence" of docs/design/phase0-architecture.md §1: the pure packages
// (@mw/canon, @mw/core, @mw/verify, @mw/decision, @mw/monitor) may not reach wall clocks,
// randomness, timers, I/O, floating-point helpers or JSON number parsing from
// their `src` trees. Tests and CLI wrappers live outside `src` and are not fenced.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const PURE_SRC = ['packages/{canon,core,verify,decision,monitor}/src/**/*.ts'];

const bannedGlobal = (name, message) => ({ name, message });

const FENCE_GLOBALS = [
  bannedGlobal('Date', 'Pure packages must not read the wall clock.'),
  bannedGlobal('performance', 'Pure packages must not read the wall clock.'),
  bannedGlobal('setTimeout', 'Pure packages must not use timers.'),
  bannedGlobal('setInterval', 'Pure packages must not use timers.'),
  bannedGlobal('setImmediate', 'Pure packages must not use timers.'),
  bannedGlobal('clearTimeout', 'Pure packages must not use timers.'),
  bannedGlobal('clearInterval', 'Pure packages must not use timers.'),
  bannedGlobal('clearImmediate', 'Pure packages must not use timers.'),
  bannedGlobal('queueMicrotask', 'Pure packages must stay synchronous.'),
  bannedGlobal('fetch', 'Pure packages must not do network I/O.'),
  bannedGlobal('XMLHttpRequest', 'Pure packages must not do network I/O.'),
  bannedGlobal('WebSocket', 'Pure packages must not do network I/O.'),
  bannedGlobal('process', 'Pure packages must not read process state (env, hrtime, argv).'),
  bannedGlobal('parseFloat', 'No floats: quantities are BigInt internally and decimal strings in records.'),
  bannedGlobal('parseInt', 'Use BigInt with the IntString validators of @mw/canon.'),
  bannedGlobal('Number', 'No JSON/number conversion: use BigInt with the IntString validators of @mw/canon.'),
  bannedGlobal('Math', 'No floating-point math (and no Math.random): use BigInt arithmetic.'),
  bannedGlobal('crypto', 'Use createHash from node:crypto; the Web Crypto global offers randomness.'),
  bannedGlobal('Float32Array', 'No floats in pure packages.'),
  bannedGlobal('Float64Array', 'No floats in pure packages.'),
  bannedGlobal('Intl', 'Locale-dependent behaviour is not deterministic across hosts.'),
];

// Only node:crypto is allowed, and from it only hashing (no randomness).
const FENCE_IMPORT_PATTERNS = [
  {
    regex: '^(node:)?(?!crypto$)(assert|async_hooks|buffer|child_process|cluster|console|dgram|diagnostics_channel|dns|domain|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|punycode|querystring|readline|repl|sqlite|stream|string_decoder|sys|test|timers|tls|trace_events|tty|url|util|v8|vm|wasi|worker_threads|zlib)(/.*)?$',
    message: 'Pure packages must not import Node built-ins other than node:crypto (hashing only).',
  },
  {
    regex: '^(better-sqlite3|@mw/(store-sqlite|engine))(/.*)?$',
    message: 'Pure packages must not depend on storage or engine packages.',
  },
  {
    // canon, core and verify must stay free of decision providers (Replay/Verify never call one);
    // @mw/decision's own files import each other relatively and are not affected.
    regex: '^@mw/decision(/.*)?$|(^|/)decision/src(/|$)',
    message: 'Only the engine may depend on @mw/decision: canon, core and verify must not be able to reach a decision provider.',
  },
];

const FENCE_IMPORT_PATHS = [
  {
    name: 'node:crypto',
    importNames: [
      'randomBytes',
      'randomInt',
      'randomUUID',
      'randomFill',
      'randomFillSync',
      'getRandomValues',
      'webcrypto',
      'subtle',
      'generateKey',
      'generateKeySync',
      'generateKeyPair',
      'generateKeyPairSync',
      'generatePrime',
      'generatePrimeSync',
    ],
    message: 'Pure packages may use node:crypto for hashing only.',
  },
  { name: 'crypto', message: "Import 'node:crypto' (hashing only)." },
];

const FENCE_SYNTAX = [
  {
    selector: "MemberExpression[object.name='JSON'][property.name='parse']",
    message: 'JSON.parse turns number tokens into floats and accepts duplicate keys: use parseStrict from @mw/canon.',
  },
  {
    selector: "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(toFixed|toPrecision|toExponential|toLocaleString|toLocaleUpperCase|toLocaleLowerCase|localeCompare)$/]",
    message: 'Float formatting and locale-dependent operations are not deterministic.',
  },
  {
    selector: "Literal[raw=/^(\\d[\\d_]*\\.\\d|\\.\\d|\\d[\\d_]*[eE])/]",
    message: 'No floating-point literals in pure packages.',
  },
  {
    selector: "BinaryExpression[operator='/'], AssignmentExpression[operator='/=']",
    message: 'Number division yields floats. BigInt division must go through an explicitly named helper outside this rule if ever needed.',
  },
  {
    selector: 'NewExpression[callee.name=/^(Worker|SharedArrayBuffer)$/]',
    message: 'Pure packages must stay single-threaded and synchronous.',
  },
  {
    selector: 'ImportExpression',
    message: 'No dynamic imports in pure packages.',
  },
  {
    selector: 'AwaitExpression, FunctionDeclaration[async=true], FunctionExpression[async=true], ArrowFunctionExpression[async=true]',
    message: 'State transitions are synchronous pure functions.',
  },
];

export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', 'coverage/**', 'tools/**', 'fixtures/**', 'docs/**', 'tmp/**'],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [...tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: false, allowBoolean: false }],
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      eqeqeq: ['error', 'always'],
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    // The determinism fence.
    files: PURE_SRC,
    rules: {
      'no-restricted-globals': ['error', ...FENCE_GLOBALS],
      'no-restricted-imports': ['error', { paths: FENCE_IMPORT_PATHS, patterns: FENCE_IMPORT_PATTERNS }],
      'no-restricted-syntax': ['error', ...FENCE_SYNTAX],
      'no-restricted-properties': [
        'error',
        { object: 'globalThis', message: 'Reach globals directly so the determinism fence can see them.' },
        { object: 'Number', property: 'parseFloat', message: 'No floats in pure packages.' },
        { object: 'Symbol', property: 'asyncIterator', message: 'Pure packages are synchronous.' },
      ],
    },
  },
  {
    // Tests exercise hostile inputs and build fixtures by hand.
    files: ['**/test/**/*.ts', 'tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-confusing-void-expression': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
    },
  },
  {
    files: ['eslint.config.js'],
    languageOptions: { globals: { URL: 'readonly' } },
  },
);
