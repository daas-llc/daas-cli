export const ExitCode = {
  SUCCESS: 0,
  ERROR: 1,
  USAGE: 2,
  SIGINT: 130,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export class CliError extends Error {
  public readonly exitCode: ExitCodeValue;
  public readonly hint?: string;

  constructor(
    message: string,
    options: { exitCode?: ExitCodeValue; hint?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CliError";
    this.exitCode = options.exitCode ?? ExitCode.ERROR;
    this.hint = options.hint;
  }
}

export class ValidationError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, { exitCode: ExitCode.USAGE, hint });
    this.name = "ValidationError";
  }
}

export class AuthOrPlanError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, { exitCode: ExitCode.USAGE, hint });
    this.name = "AuthOrPlanError";
  }
}

export function formatError(err: unknown, verbose = false): string {
  if (err instanceof CliError) {
    const lines = [`Error: ${err.message}`];
    if (err.hint) {
      lines.push(`Hint: ${err.hint}`);
    }
    if (verbose && err.stack) {
      lines.push("", err.stack);
    }
    return lines.join("\n");
  }

  if (err instanceof Error) {
    const lines = [`Error: ${err.message}`];
    if (verbose && err.stack) {
      lines.push("", err.stack);
    }
    return lines.join("\n");
  }

  return `Error: ${String(err)}`;
}

export function getExitCode(err: unknown): ExitCodeValue {
  if (err instanceof CliError) {
    return err.exitCode;
  }
  return ExitCode.ERROR;
}
