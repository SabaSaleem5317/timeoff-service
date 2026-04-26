import type { Config } from 'jest';

/**
 * Combined-coverage config for `npm run test:cov`. Runs unit + integration +
 * E2E tests in one pass so the coverage report reflects what is genuinely
 * covered across the full test pyramid (rather than unit-only, which under-
 * counts code that's primarily integration-tested — e.g. batch-sync's
 * multi-pending-verify branches).
 */
const config: Config = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: '.*\\.(spec|integration\\.spec|e2e\\.spec)\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': 'ts-jest',
  },
  collectCoverageFrom: [
    'apps/timeoff-service/src/**/*.(t|j)s',
    'libs/contracts/src/**/*.(t|j)s',
    '!**/*.module.ts',
    '!**/main.ts',
    '!**/index.ts',
    '!**/*.dto.ts',
    '!**/*.entity.ts',
  ],
  coverageDirectory: './coverage',
  coverageReporters: ['text', 'text-summary', 'html', 'json-summary', 'lcov'],
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/test/setup.ts'],
  moduleNameMapper: {
    '^@contracts$': '<rootDir>/libs/contracts/src',
    '^@contracts/(.*)$': '<rootDir>/libs/contracts/src/$1',
  },
  coverageThreshold: {
    global: {
      lines: 90,
      branches: 85,
      functions: 90,
      statements: 90,
    },
    './apps/timeoff-service/src/balances/': {
      lines: 98,
      branches: 85,
      functions: 100,
      statements: 98,
    },
  },
  // Integration + e2e tests use real ports + DB transactions; serialise so
  // they don't fight each other.
  maxWorkers: 1,
  testTimeout: 60_000,
};

export default config;
