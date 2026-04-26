import type { Config } from 'jest';

const config: Config = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: '.*\\.integration\\.spec\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': 'ts-jest',
  },
  collectCoverageFrom: [
    'apps/timeoff-service/src/**/*.(t|j)s',
    'apps/hcm-mock/src/**/*.(t|j)s',
    'libs/contracts/src/**/*.(t|j)s',
    '!**/*.module.ts',
    '!**/main.ts',
    '!**/index.ts',
    '!**/*.dto.ts',
    '!**/*.entity.ts',
  ],
  coverageDirectory: './coverage-integration',
  coverageReporters: ['text', 'text-summary', 'html', 'json-summary', 'lcov'],
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/test/setup.ts'],
  moduleNameMapper: {
    '^@contracts$': '<rootDir>/libs/contracts/src',
    '^@contracts/(.*)$': '<rootDir>/libs/contracts/src/$1',
  },
  testTimeout: 30000,
};

export default config;
