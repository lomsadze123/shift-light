// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');
const prettierConfig = require('eslint-config-prettier/flat');

// Imports that would tie code to one platform (React Native, Expo, or Node).
// Pure modules must run both in Node (tests, scripts) and in the app.
const platformImports = {
  group: [
    'react',
    'react/*',
    'react-native',
    'react-native/*',
    'react-native-*',
    // Scoped React Native packages, e.g. @react-native-async-storage/async-storage.
    '@react-native/*',
    '@react-native-*/*',
    'expo',
    'expo/*',
    'expo-*',
    '@expo/*',
    'net',
    'node:net',
    'fs',
    'fs/*',
    'node:fs',
    'node:fs/*',
  ],
  message: 'Pure module: no React, React Native, Expo, net or fs imports (see CLAUDE.md).',
};

// Dependency direction is ui → core ← transports, so core never imports either.
const coreOutwardImports = {
  group: ['**/ui', '**/ui/**', '**/transports', '**/transports/**'],
  message: 'src/core must not import from ui or transports (ui → core ← transports).',
};

// Transports may use core, never the UI.
const transportOutwardImports = {
  group: ['**/ui', '**/ui/**'],
  message: 'Transports must not import from ui (ui → core ← transports).',
};

// Pure modules also must not lean on Node built-ins or Node-only globals: they don't exist in
// React Native (Hermes), so the code would pass the Node tests and crash in the app.
const pureRules = {
  'import/no-nodejs-modules': 'error',
  'no-restricted-globals': ['error', 'Buffer', 'process', '__dirname', '__filename', 'require'],
};

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['dist/*', '.expo/*', 'ios/*', 'android/*'],
  },
  {
    // CLAUDE.md: avoid `any`. If one is unavoidable, disable this rule for that line with a
    // comment explaining why.
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: ['src/transports/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [transportOutwardImports] }],
    },
  },
  {
    // Pure transports. Platform-specific ones (tcpNode, tcpNative, ble) are not listed.
    files: [
      'src/transports/simulatedCar.ts',
      'src/transports/mock.ts',
      'src/transports/tcp.ts',
      'src/transports/bleHelpers.ts',
    ],
    rules: {
      'no-restricted-imports': ['error', { patterns: [platformImports, transportOutwardImports] }],
      ...pureRules,
    },
  },
  {
    files: ['src/core/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [platformImports, coreOutwardImports] }],
      ...pureRules,
    },
  },
  {
    // Core tests may use the pure transports (e.g. the mock car) to exercise the core end to
    // end. They must still run in Node, so ui and platform transports stay forbidden.
    files: ['src/core/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            platformImports,
            {
              group: [
                '**/ui',
                '**/ui/**',
                '**/transports/ble',
                '**/transports/tcpNative',
                '**/transports/tcpNode',
              ],
              message: 'Core tests may only use the pure transports (mock, simulatedCar, tcp).',
            },
          ],
        },
      ],
    },
  },
  // Must stay last: turns off every ESLint rule that conflicts with Prettier.
  prettierConfig,
]);
