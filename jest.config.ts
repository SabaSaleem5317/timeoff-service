import type { Config } from 'jest';

const config: Config = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: '.*\\.spec\\.ts$',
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
      // The concurrency-critical surface. Lines below 100% are limited to
      // defensive "should be impossible" throws (e.g., row-vanished-after-
      // update branches). Branches < 95% are similar defensive guards.
      lines: 98,
      branches: 85,
      functions: 100,
      statements: 98,
    },
  },
  testPathIgnorePatterns: ['/node_modules/', '/dist/', '\\.integration\\.spec\\.ts$', '\\.e2e\\.spec\\.ts$'],
};

export default config;
