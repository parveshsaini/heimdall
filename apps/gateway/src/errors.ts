/** An error to show to the caller, in OpenAI's shape. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly param: string | null;
  /** Seconds after which the same request would work. */
  readonly retryAfter: number | undefined;

  constructor(
    status: number,
    message: string,
    details: {
      code?: string | null;
      param?: string | null;
      cause?: unknown;
      retryAfter?: number;
    } = {},
  ) {
    super(message, { cause: details.cause });
    this.status = status;
    this.code = details.code ?? null;
    this.param = details.param ?? null;
    this.retryAfter = details.retryAfter;
  }

  get body() {
    const { status, message, param, code } = this;
    const mistake = status === 429 ? "rate_limit_error" : "invalid_request_error";
    return { error: { message, type: status < 500 ? mistake : "server_error", param, code } };
  }
}

/** A provider gave no usable answer. The message is for our log, so it must never quote a reply. */
export class ProviderError extends Error {
  /** A brief fault, so the same provider may well answer a moment later. */
  readonly mayPass: boolean;

  constructor(message: string, details: { mayPass?: boolean; cause?: unknown } = {}) {
    super(message, { cause: details.cause });
    this.mayPass = details.mayPass ?? false;
  }
}

/** Decides what a caller may know about an error. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ProviderError) {
    return new ApiError(503, "The model is unavailable right now. Please try again.", {
      code: "provider_unavailable",
    });
  }
  // Fastify's own errors, such as a body that isn't JSON.
  if (error instanceof Error && "statusCode" in error && Number(error.statusCode) < 500) {
    return new ApiError(Number(error.statusCode), error.message);
  }
  return new ApiError(500, "Something went wrong on our side");
}
