import { type SpawnSyncOptionsWithStringEncoding, spawn, spawnSync } from "node:child_process";

export interface ExecResult {
  status: number;
  stdout: string;
  stderr: string;
  error?: Error;
  timedOut?: boolean;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  inheritStdio?: boolean;
  env?: NodeJS.ProcessEnv;
  input?: string;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export type BinaryRunner = (
  binary: string,
  args: readonly string[],
  options?: ExecOptions,
) => Promise<ExecResult>;

/**
 * Execute an external binary safely with an explicit argument array (`shell: false`)
 * and an explicit timeout to prevent hangs or command injection.
 */
export function runBinary(
  binary: string,
  args: readonly string[],
  options: ExecOptions = {},
): ExecResult {
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (options.inheritStdio) {
    const res = spawnSync(binary, [...args], {
      stdio: options.input !== undefined ? ["pipe", "inherit", "inherit"] : "inherit",
      shell: false,
      cwd: options.cwd,
      timeout,
      env: options.env,
      input: options.input,
    });
    const timedOut = isTimeoutError(res.error);
    return {
      status: res.status ?? (timedOut ? 124 : 1),
      stdout: "",
      stderr: "",
      error: res.error,
      timedOut,
    };
  }

  const spawnOpts: SpawnSyncOptionsWithStringEncoding = {
    encoding: "utf8",
    shell: false,
    cwd: options.cwd,
    timeout,
    maxBuffer: MAX_BUFFER_BYTES,
    env: options.env,
    input: options.input,
  };
  const res = spawnSync(binary, [...args], spawnOpts);
  const timedOut = isTimeoutError(res.error);
  return {
    status: res.status ?? (timedOut ? 124 : 1),
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error,
    timedOut,
  };
}

/**
 * Asynchronous binary execution with `shell: false`, optional stdin piping
 * (keeping secrets out of argv/process lists), and explicit timeout.
 */
export function runBinaryAsync(
  binary: string,
  args: readonly string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  if (options.inheritStdio) {
    return Promise.resolve(runBinary(binary, args, options));
  }

  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise((resolve) => {
    const child = spawn(binary, [...args], {
      shell: false,
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const finish = (result: ExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeout);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= MAX_BUFFER_BYTES) stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_BUFFER_BYTES) stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      finish({
        status: timedOut ? 124 : 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error: err,
        timedOut,
      });
    });

    child.on("close", (code) => {
      finish({
        status: code ?? (timedOut ? 124 : 1),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });

    if (options.input !== undefined) {
      child.stdin.write(options.input, "utf8");
    }
    child.stdin.end();
  });
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  shouldRetry?: (result: ExecResult) => boolean;
}

/**
 * Bounded exponential backoff wrapper for transient failures / rate limits (429, 5xx, timeout).
 */
export async function runWithBackoff(
  fn: () => Promise<ExecResult>,
  options: RetryOptions = {},
): Promise<ExecResult> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 5_000;
  const shouldRetry = options.shouldRetry ?? defaultShouldRetry;

  let lastResult: ExecResult = { status: 1, stdout: "", stderr: "" };
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    lastResult = await fn();
    if (lastResult.status === 0 || attempt === maxRetries || !shouldRetry(lastResult)) {
      return lastResult;
    }
    const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return lastResult;
}

function defaultShouldRetry(result: ExecResult): boolean {
  if (result.timedOut) return true;
  const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
  return (
    combined.includes("429") ||
    combined.includes("rate limit") ||
    combined.includes("too many requests") ||
    combined.includes("502") ||
    combined.includes("503") ||
    combined.includes("504") ||
    combined.includes("temporarily unavailable")
  );
}

function isTimeoutError(err: Error | undefined): boolean {
  if (!err) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ETIMEDOUT" || err.message.toLowerCase().includes("timed out");
}
