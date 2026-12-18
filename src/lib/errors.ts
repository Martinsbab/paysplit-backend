export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (code: string, message: string, details?: unknown) =>
  new AppError(400, code, message, details);

export const unauthorized = (message = 'Authentication required.', code = 'unauthorized') =>
  new AppError(401, code, message);

export const forbidden = (message = 'You do not have access to this resource.', code = 'forbidden') =>
  new AppError(403, code, message);

export const notFound = (message = 'Resource not found.', code = 'not_found') =>
  new AppError(404, code, message);

export const conflict = (code: string, message: string, details?: unknown) =>
  new AppError(409, code, message, details);

export const unprocessable = (code: string, message: string, details?: unknown) =>
  new AppError(422, code, message, details);

export const serviceUnavailable = (code: string, message: string, details?: unknown) =>
  new AppError(503, code, message, details);
