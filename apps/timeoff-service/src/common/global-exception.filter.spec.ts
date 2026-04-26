import { ArgumentsHost, BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { GlobalExceptionFilter } from './global-exception.filter';
import { BusinessError } from './business-error';

function makeHost(): { host: ArgumentsHost; status: jest.Mock; json: jest.Mock } {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => ({}),
      getNext: () => ({}),
    }),
  } as unknown as ArgumentsHost;
  return { host, status, json };
}

describe('GlobalExceptionFilter', () => {
  let filter: GlobalExceptionFilter;

  beforeEach(() => {
    filter = new GlobalExceptionFilter();
  });

  it('translates BusinessError into the uniform envelope with its code + status', () => {
    const { host, status, json } = makeHost();
    const err = BusinessError.conflict('OVERLAPPING_REQUEST', 'overlap');
    filter.catch(err, host);
    expect(status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(json).toHaveBeenCalledWith({
      error: { code: 'OVERLAPPING_REQUEST', message: 'overlap' },
    });
  });

  it('preserves details when BusinessError has them', () => {
    const { host, json } = makeHost();
    filter.catch(
      BusinessError.unprocessable('REQUEST_TOO_LONG', 'too long', { days: 100 }),
      host,
    );
    expect(json).toHaveBeenCalledWith({
      error: { code: 'REQUEST_TOO_LONG', message: 'too long', details: { days: 100 } },
    });
  });

  it('translates a NestJS HttpException with array of validation messages', () => {
    const { host, status, json } = makeHost();
    const exc = new BadRequestException({ message: ['startDate must be ISO', 'days must be int'] });
    filter.catch(exc, host);
    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'BAD_REQUEST',
        message: 'startDate must be ISO; days must be int',
        details: { validationErrors: ['startDate must be ISO', 'days must be int'] },
      },
    });
  });

  it('translates a generic HttpException with string message', () => {
    const { host, status, json } = makeHost();
    filter.catch(new HttpException({ message: 'forbidden!' }, HttpStatus.FORBIDDEN), host);
    expect(status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
    expect(json).toHaveBeenCalledWith({
      error: { code: 'FORBIDDEN', message: 'forbidden!' },
    });
  });

  it('catches unknown errors as 500 INTERNAL_ERROR', () => {
    const { host, status, json } = makeHost();
    filter.catch(new Error('boom'), host);
    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(json).toHaveBeenCalledWith({
      error: { code: 'INTERNAL_ERROR', message: 'boom' },
    });
  });

  it('catches non-Error throws as 500 with default message', () => {
    const { host, json } = makeHost();
    filter.catch('plain string thrown', host);
    expect(json).toHaveBeenCalledWith({
      error: { code: 'INTERNAL_ERROR', message: 'Unexpected error' },
    });
  });

  it('maps HTTP status codes to canonical codes', () => {
    const cases: Array<[number, string]> = [
      [HttpStatus.UNAUTHORIZED, 'UNAUTHORIZED'],
      [HttpStatus.NOT_FOUND, 'NOT_FOUND'],
      [HttpStatus.CONFLICT, 'CONFLICT'],
      [HttpStatus.UNPROCESSABLE_ENTITY, 'UNPROCESSABLE_ENTITY'],
      [HttpStatus.GATEWAY_TIMEOUT, 'INTERNAL_ERROR'],
    ];
    for (const [status, expectedCode] of cases) {
      const { host, json } = makeHost();
      filter.catch(new HttpException({ message: 'x' }, status), host);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ code: expectedCode }),
        }),
      );
    }
  });
});
