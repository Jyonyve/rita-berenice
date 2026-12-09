import type { ApiErrorResponse } from '@rita-berenice/shared/api';
import type { ApiError } from '@rita-berenice/shared/domain';

/** Preserve the legacy envelope while distinguishing an explicitly public message. */
export function toApiErrorResponse(error: ApiError): ApiErrorResponse {
  return {
    status: 'error',
    code: error.status,
    message: error.clientMessage || error.message,
    ...(error.clientMessage !== undefined ? { clientMessage: error.clientMessage } : {}),
    ...(error.details !== undefined ? { details: error.details } : {}),
  };
}
