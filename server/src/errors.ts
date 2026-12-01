export class HttpError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message ?? code);
  }
}
export const bad = (code: string, msg?: string) => new HttpError(400, code, msg);
export const unauthorized = (code = 'UNAUTHORIZED') => new HttpError(401, code);
export const forbidden = (code = 'FORBIDDEN') => new HttpError(403, code);
export const notFound = (code = 'NOT_FOUND') => new HttpError(404, code);
export const conflict = (code: string) => new HttpError(409, code);
