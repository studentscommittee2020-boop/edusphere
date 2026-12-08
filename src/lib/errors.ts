export type ErrorCode =
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "CONFLICT"
  | "UNPROCESSABLE_ENTITY"
  | "INTERNAL_SERVER_ERROR"
  | "SERVICE_UNAVAILABLE";

export type HTTPStatus = 400 | 401 | 403 | 404 | 409 | 422 | 500 | 503;

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;
  readonly httpStatus: HTTPStatus;

  constructor(
    code: ErrorCode,
    message: string,
    httpStatus: HTTPStatus = 500,
    details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export function getHttpStatus(error: unknown): HTTPStatus {
  if (error instanceof ApiError) {
    return error.httpStatus;
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (msg.includes("not found") || msg.includes("no rows")) return 404;
    if (msg.includes("unauthorized") || msg.includes("auth")) return 401;
    if (msg.includes("forbidden") || msg.includes("permission")) return 403;
    if (msg.includes("conflict") || msg.includes("unique")) return 409;
    if (msg.includes("invalid") || msg.includes("validation")) return 422;
  }
  return 500;
}

export function getSafeErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    const msg = error.message;
    const lowerMsg = msg.toLowerCase();
    if (lowerMsg.includes("foreign key constraint")) {
      return "This resource is referenced elsewhere and cannot be deleted";
    }
    if (lowerMsg.includes("unique constraint")) {
      return "This record already exists";
    }
    if (lowerMsg.includes("check constraint")) {
      return "Invalid data provided";
    }
    if (lowerMsg.includes("token")) {
      return "Authentication failed";
    }
    return msg;
  }
  return "An unexpected error occurred";
}

export class ValidationError extends Error {
  readonly details: Record<string, string>;

  constructor(details: Record<string, string> = {}) {
    super("Validation failed");
    this.name = "ValidationError";
    this.details = details;
  }
}

export class NotFoundError extends Error {
  constructor(resource: string, id?: string) {
    super(id ? `${resource} with ID ${id} not found` : `${resource} not found`);
    this.name = "NotFoundError";
  }
}

export class UnauthorizedError extends Error {
  constructor(message = "User is not authenticated") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenError extends Error {
  constructor(message = "User does not have permission for this action") {
    super(message);
    this.name = "ForbiddenError";
  }
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export function formatErrorResponse(error: unknown): {
  success: false;
  error: {
    code: ErrorCode;
    message: string;
    details?: unknown;
  };
} {
  let code: ErrorCode = "INTERNAL_SERVER_ERROR";
  let message = "An unexpected error occurred";
  let details: unknown;

  if (error instanceof ApiError) {
    code = error.code;
    message = error.message;
    details = error.details;
  } else if (error instanceof ValidationError) {
    code = "VALIDATION_ERROR";
    message = "Validation failed";
    details = error.details;
  } else if (error instanceof NotFoundError) {
    code = "NOT_FOUND";
    message = error.message;
  } else if (error instanceof UnauthorizedError) {
    code = "UNAUTHORIZED";
    message = error.message;
  } else if (error instanceof ForbiddenError) {
    code = "FORBIDDEN";
    message = error.message;
  } else if (error instanceof ConflictError) {
    code = "CONFLICT";
    message = error.message;
  } else if (error instanceof Error) {
    message = getSafeErrorMessage(error);
    if (message.includes("Validation")) code = "VALIDATION_ERROR";
    else if (message.includes("not found")) code = "NOT_FOUND";
    else if (message.includes("permission")) code = "FORBIDDEN";
    else if (message.includes("Authentication")) code = "UNAUTHORIZED";
  } else if (typeof error === "string") {
    message = error;
  }

  return {
    success: false,
    error: {
      code,
      message,
      ...(details !== undefined && details !== null ? { details } : {}),
    },
  };
}

export function formatSuccessResponse<T>(data: T): { success: true; data: T } {
  return {
    success: true,
    data,
  };
}

export function assert(
  condition: boolean,
  errorClass: new (msg: string) => Error,
  message: string,
): asserts condition {
  if (!condition) {
    throw new errorClass(message);
  }
}

export function requireValue<T>(
  value: T | null | undefined,
  resource: string,
  id?: string,
): T {
  if (value === null || value === undefined) {
    throw new NotFoundError(resource, id);
  }
  return value;
}
