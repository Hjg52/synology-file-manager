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

export function mapFileStationError(code: number): AppError {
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
