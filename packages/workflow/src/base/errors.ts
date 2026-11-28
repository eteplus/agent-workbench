export type WorkflowErrorOptions = ErrorOptions & {
  details?: Record<string, unknown>;
};

export class WorkflowError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, options?: WorkflowErrorOptions) {
    const resolvedMessage = message ? `${code}: ${message}` : code;
    super(resolvedMessage, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'WorkflowError';
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function parseErrorCode(message: string): string | undefined {
  const code = message.split(':', 1)[0];
  return /^[a-z][a-z0-9_]*$/.test(code) ? code : undefined;
}

export function getErrorCode(error: unknown): string | undefined {
  if (error instanceof WorkflowError) {
    return error.code;
  }
  if (error instanceof Error) {
    return parseErrorCode(error.message);
  }
  return undefined;
}

export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function assertWorkflow(
  value: unknown,
  code: string,
  message = '',
  details?: Record<string, unknown>,
): asserts value {
  if (!value) {
    throw new WorkflowError(code, message, details ? { details } : undefined);
  }
}

export function assertCondition(value: unknown, reason: string): asserts value {
  if (!value) {
    const code = parseErrorCode(reason) ?? 'workflow_error';
    let message = reason;
    if (reason === code) {
      message = '';
    } else if (reason.startsWith(`${code}:`)) {
      message = reason.slice(code.length + 1).trimStart();
    }
    throw new WorkflowError(code, message);
  }
}
