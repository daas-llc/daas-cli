import { ValidationError } from "./errors.js";

/**
 * Write structured JSON data strictly to stdout.
 */
export function writeJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Write plain text data strictly to stdout (for non-JSON human output).
 */
export function writeStdout(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

export function isInteractiveTty(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * Ensure we never hang waiting for interactive input in CI/CD or piped contexts.
 */
export function requireInteractiveOrFlag(flagHint: string): void {
  if (!isInteractiveTty()) {
    throw new ValidationError(
      "Cannot prompt interactively in a non-TTY environment.",
      `Pass ${flagHint} explicitly when running in CI/CD or piped shells.`,
    );
  }
}
