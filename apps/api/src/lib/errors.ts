export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}
export const badRequest = (code: string, msg: string, details?: unknown) => new HttpError(400, code, msg, details);
export const unauthorized = (msg = 'Sign in required') => new HttpError(401, 'unauthorized', msg);
export const forbidden = (code: string, msg: string, details?: unknown) => new HttpError(403, code, msg, details);
export const notFound = (what = 'Not found') => new HttpError(404, 'not_found', what);
export const conflict = (code: string, msg: string, details?: unknown) => new HttpError(409, code, msg, details);
/** FR-SUB-04: a usage limit blocks only the action that exceeds it, and offers the add-on. */
export const limitReached = (limit: string, addons: unknown[]) =>
  new HttpError(402, 'limit_reached', `The package limit for ${limit} is reached`, { limit, addons });
