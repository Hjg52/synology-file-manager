/**
 * Application error with a stable machine-readable code. Messages are safe to
 * show to users; never put credentials, session ids or tokens in them.
 */
export type ErrorCode =
  | "NOT_CONFIGURED"
  | "DSM_UNREACHABLE"
  | "DSM_ERROR"
  | "DSM_API_UNAVAILABLE"
  | "INVALID_CREDENTIALS"
  | "OTP_REQUIRED"
  | "OTP_INVALID"
  | "OTP_ENFORCED"
  | "ACCOUNT_DISABLED"
  | "PASSWORD_EXPIRED"
  | "IP_BLOCKED"
  | "TOO_MANY_ATTEMPTS"
  | "UNAUTHENTICATED"
  | "SESSION_EXPIRED"
  | "FORBIDDEN"
  | "CSRF_FAILED"
  | "ACCESS_DENIED_EDGE"
  | "EDGE_UNAVAILABLE"
  | "NOT_FOUND"
  | "INVALID_REQUEST"
  | "INVALID_PATH"
  | "CONFLICT"
  | "CHANGED"
  /** An upload's name is already taken by a file; nothing was sent yet (TD-035). */
  | "EXISTS"
  /** As EXISTS, but by a folder, which a file can't replace. */
  | "EXISTS_FOLDER"
  | "LOCKED"
  | "BUSY"
  | "INTERNAL";

const STATUS: Record<ErrorCode, number> = {
  NOT_CONFIGURED: 503,
  DSM_UNREACHABLE: 502,
  DSM_ERROR: 502,
  DSM_API_UNAVAILABLE: 502,
  INVALID_CREDENTIALS: 401,
  OTP_REQUIRED: 401,
  OTP_INVALID: 401,
  OTP_ENFORCED: 403,
  ACCOUNT_DISABLED: 403,
  PASSWORD_EXPIRED: 403,
  IP_BLOCKED: 403,
  TOO_MANY_ATTEMPTS: 429,
  UNAUTHENTICATED: 401,
  SESSION_EXPIRED: 401,
  FORBIDDEN: 403,
  CSRF_FAILED: 403,
  ACCESS_DENIED_EDGE: 403,
  EDGE_UNAVAILABLE: 503,
  NOT_FOUND: 404,
  INVALID_REQUEST: 400,
  INVALID_PATH: 400,
  CONFLICT: 409,
  CHANGED: 409,
  EXISTS: 409,
  EXISTS_FOLDER: 409,
  LOCKED: 423,
  BUSY: 503,
  INTERNAL: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  /** Raw DSM error code, for logs and diagnostics. */
  readonly dsmCode?: number;

  constructor(code: ErrorCode, message: string, opts: { dsmCode?: number; cause?: unknown } = {}) {
    super(message, { cause: opts.cause });
    this.name = "AppError";
    this.code = code;
    this.status = STATUS[code];
    this.dsmCode = opts.dsmCode;
  }
}

/** The file being saved is no longer the version that was opened (text editor, TD-039). */
export const changedError = (exists: boolean) =>
  new AppError("CHANGED", exists ? "This file was changed on the NAS after you opened it." : "This file is no longer on the NAS. It was moved, renamed or deleted after you opened it.");
