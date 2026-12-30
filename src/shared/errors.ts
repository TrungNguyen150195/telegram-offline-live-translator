/** Typed error taxonomy so the UI can map every failure to an AC-12..AC-16 state. */

export enum ErrorCode {
  InitDataMissing = 'INIT_DATA_MISSING',
  InitDataInvalid = 'INIT_DATA_INVALID',
  MicPermissionDenied = 'MIC_PERMISSION_DENIED',
  MicUnavailable = 'MIC_UNAVAILABLE',
  FeatureUnsupported = 'FEATURE_UNSUPPORTED',
  NetworkOffline = 'NETWORK_OFFLINE',
  DownloadFailed = 'DOWNLOAD_FAILED',
  ChecksumMismatch = 'CHECKSUM_MISMATCH',
  StorageQuotaExceeded = 'STORAGE_QUOTA_EXCEEDED',
  ModelNotInstalled = 'MODEL_NOT_INSTALLED',
  SessionBackgrounded = 'SESSION_BACKGROUNDED',
  Unknown = 'UNKNOWN',
}

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly retryable = false,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  // Web standard DOMException names for getUserMedia failures.
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new AppError(ErrorCode.MicPermissionDenied, 'Microphone permission denied.', false, err);
  }
  if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError') {
    return new AppError(ErrorCode.MicUnavailable, 'Microphone is unavailable or busy.', true, err);
  }
  if (err instanceof Error && err.message === 'QuotaExceededError') {
    return new AppError(ErrorCode.StorageQuotaExceeded, 'Storage quota exceeded.', true, err);
  }
  return new AppError(ErrorCode.Unknown, err instanceof Error ? err.message : String(err), false, err);
}
