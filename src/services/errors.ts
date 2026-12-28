// ---------------------------------------------------------------------------
// Service-layer error types
// ---------------------------------------------------------------------------

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class DuplicateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DuplicateError';
  }
}

/** The operation conflicts with the current board state (e.g. group claimed by another agent). */
export class ConflictError extends Error {
  /** Set when clients react to this case in a special way. */
  readonly code?: string;
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

/** Known, but not allowed. */
export class ForbiddenError extends Error {
  readonly code?: string;
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}
