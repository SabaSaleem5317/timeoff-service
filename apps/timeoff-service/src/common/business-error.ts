import { HttpStatus } from '@nestjs/common';

/**
 * Domain error type. Thrown by services and translated by GlobalExceptionFilter
 * into the uniform `{ error: { code, message, details } }` envelope (TRD §6).
 */
export class BusinessError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus: number = HttpStatus.BAD_REQUEST,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BusinessError';
  }

  static notFound(code: string, message: string, details?: Record<string, unknown>): BusinessError {
    return new BusinessError(code, message, HttpStatus.NOT_FOUND, details);
  }

  static conflict(code: string, message: string, details?: Record<string, unknown>): BusinessError {
    return new BusinessError(code, message, HttpStatus.CONFLICT, details);
  }

  static forbidden(code: string, message: string, details?: Record<string, unknown>): BusinessError {
    return new BusinessError(code, message, HttpStatus.FORBIDDEN, details);
  }

  static unprocessable(code: string, message: string, details?: Record<string, unknown>): BusinessError {
    return new BusinessError(code, message, HttpStatus.UNPROCESSABLE_ENTITY, details);
  }

  static badRequest(code: string, message: string, details?: Record<string, unknown>): BusinessError {
    return new BusinessError(code, message, HttpStatus.BAD_REQUEST, details);
  }
}
