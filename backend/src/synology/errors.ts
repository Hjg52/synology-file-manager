import { AppError } from "../errors.js";

/**
 * DSM error code mapping. Sources: Synology "DSM Login Web API Guide" (2023)
 * and "File Station Official API" guide. See docs/PHASE0_FINDINGS.md.
 *
 * DSM error codes are API-specific: 400 means "wrong password" for
 * SYNO.API.Auth but "invalid parameter" for SYNO.FileStation.*. Always map in
 * the context of the API family that produced the error.
 */

/** Common codes that mean the DSM session is no longer usable. */
export const SESSION_INVALID_CODES = new Set([106, 107, 119, 150]);

export function mapAuthError(code: number): AppError {
  switch (code) {
    case 400:
      return new AppError("INVALID_CREDENTIALS", "Incorrect username or password.", { dsmCode: code });
    case 401:
      return new AppError("ACCOUNT_DISABLED", "This DSM account is disabled.", { dsmCode: code });
    case 402:
      return new AppError("FORBIDDEN", "This DSM account is not permitted to sign in here.", { dsmCode: code });
    case 403:
      return new AppError("OTP_REQUIRED", "Enter the 2-step verification code from your authenticator app.", { dsmCode: code });
    case 404:
      return new AppError("OTP_INVALID", "That verification code was not accepted. Try a new code.", { dsmCode: code });
    case 406:
      return new AppError(
        "OTP_ENFORCED",
        "DSM requires this account to set up 2-step verification. Sign in to DSM directly once to enrol, then try again.",
        { dsmCode: code },
      );
    case 407:
      return new AppError("IP_BLOCKED", "DSM has blocked sign-in attempts from this server's address (DSM auto block).", { dsmCode: code });
    case 408:
    case 409:
    case 410:
      return new AppError("PASSWORD_EXPIRED", "Your DSM password has expired or must be changed. Change it in DSM, then sign in again.", { dsmCode: code });
    default:
      return mapCommonError(code) ?? new AppError("DSM_ERROR", `DSM rejected the sign-in (code ${code}).`, { dsmCode: code });
  }
}

export function mapCommonError(code: number): AppError | null {
  if (SESSION_INVALID_CODES.has(code)) {
    return new AppError("SESSION_EXPIRED", "Your NAS session has expired. Please sign in again.", { dsmCode: code });
  }
  switch (code) {
    case 102:
    case 103:
    case 104:
      return new AppError("DSM_API_UNAVAILABLE", "The NAS does not support this operation in the installed DSM version.", { dsmCode: code });
    case 105:
      return new AppError("FORBIDDEN", "You don't have permission to do that.", { dsmCode: code });
    case 101:
      return new AppError("INVALID_REQUEST", "The NAS rejected the request parameters.", { dsmCode: code });
    default:
      return null;
  }
}

/**
 * Map a File Station error. Operation-level codes (900 delete, 1000-1007
 * copy/move, 1100-1101 create folder, 1200 rename, 1800-1805 upload) are
 * generic wrappers; when DSM includes a nested per-item code (e.g. 407 no
 * permission, 408 not found, 414 exists) that is more precise, so it wins.
 */
export function mapFileStationError(code: number, nested?: number): AppError {
  if (nested !== undefined && nested !== code && code >= 900) {
    const inner = mapFileStationError(nested);
    if (inner.code !== "DSM_ERROR") return new AppError(inner.code, inner.message, { dsmCode: code });
  }
  const opErr = mapOperationError(code);
  if (opErr) return opErr;
  const common = mapCommonError(code);
  if (common) return common;
  switch (code) {
    case 400:
      return new AppError("INVALID_REQUEST", "The NAS rejected the request parameters.", { dsmCode: code });
    case 402:
    case 421:
      return new AppError("BUSY", "The NAS is busy. Try again in a moment.", { dsmCode: code });
    case 403:
    case 404:
    case 405:
    case 406:
    case 407:
      return new AppError("FORBIDDEN", "You don't have permission to access this item.", { dsmCode: code });
    case 408:
      return new AppError("NOT_FOUND", "That file or folder does not exist, or you can't see it.", { dsmCode: code });
    case 411:
      return new AppError("FORBIDDEN", "This location is read-only.", { dsmCode: code });
    case 412:
    case 413:
    case 418:
    case 419:
    case 420:
      return new AppError("INVALID_PATH", "That name or path is not allowed.", { dsmCode: code });
    case 414:
      return new AppError("CONFLICT", "An item with that name already exists.", { dsmCode: code });
    case 415:
    case 416:
      return new AppError("CONFLICT", "Not enough space or quota on the NAS.", { dsmCode: code });
    default:
      return new AppError("DSM_ERROR", `The NAS reported an error (code ${code}).`, { dsmCode: code });
  }
}

function mapOperationError(code: number): AppError | null {
  const e = (c: ConstructorParameters<typeof AppError>[0], m: string) => new AppError(c, m, { dsmCode: code });
  switch (code) {
    case 900:
      return e("DSM_ERROR", "The NAS couldn't delete one or more items.");
    case 1000:
      return e("DSM_ERROR", "The NAS couldn't copy one or more items.");
    case 1001:
      return e("DSM_ERROR", "The NAS couldn't move one or more items.");
    case 1002:
      return e("NOT_FOUND", "The destination folder doesn't exist, or you can't see it.");
    case 1003:
      return e("CONFLICT", "An item with that name already exists in the destination.");
    case 1004:
      return e("CONFLICT", "A file and a folder can't replace each other.");
    case 1006:
      return e("INVALID_REQUEST", "A folder can't be copied or moved into itself.");
    case 1100:
    case 1101:
      return e("DSM_ERROR", "The NAS couldn't create the folder. Check the name and your permissions.");
    case 1200:
      return e("DSM_ERROR", "The NAS couldn't rename the item. Check the name and your permissions.");
    case 1800:
    case 1801:
      return e("DSM_ERROR", "The upload was interrupted. Try again.");
    case 1802:
      return e("INVALID_REQUEST", "The NAS rejected the upload (no file name).");
    case 1803:
      return e("DSM_ERROR", "The NAS couldn't save the uploaded file.");
    case 1804:
      return e("INVALID_REQUEST", "The file is too large for the NAS's file system.");
    case 1805:
      return e("CONFLICT", "A file with that name already exists.");
    default:
      return null;
  }
}

/** DSM nests per-item errors (e.g. Delete 900 -> errors: [{code: 408, path}]). */
export function nestedCode(errors: unknown): number | undefined {
  const first = Array.isArray(errors) ? errors[0] : errors;
  const code = (first as { code?: unknown } | undefined)?.code;
  return typeof code === "number" ? code : undefined;
}

/** Background-task status payloads can carry an error once the task stops. */
export function throwIfTaskError(d: { error?: { code?: number; errors?: unknown } }): void {
  if (d.error && typeof d.error.code === "number") throw mapFileStationError(d.error.code, nestedCode(d.error.errors));
}
