import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { CliError, ExitCode } from "./errors.js";

/**
 * Prompt for a secret value without echoing characters to the terminal.
 */
export function promptHidden(promptText: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let muted = false;
    const silentOutput = new Writable({
      write(chunk, encoding, callback) {
        if (!muted) {
          process.stderr.write(chunk, encoding);
        }
        callback();
      },
    });

    const rl = createInterface({
      input: process.stdin,
      output: silentOutput,
      terminal: Boolean(process.stdin.isTTY),
    });

    rl.on("SIGINT", () => {
      rl.close();
      process.stderr.write("\n");
      reject(new CliError("Cancelled by user.", { exitCode: ExitCode.SIGINT }));
    });

    rl.question(promptText, (answer) => {
      rl.close();
      process.stderr.write("\n");
      resolve(answer);
    });
    muted = true;
  });
}

/**
 * Prompt for a simple yes/no confirmation (defaults to No).
 */
export function promptConfirm(promptText: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    rl.question(promptText, (answer) => {
      rl.close();
      const normalized = answer.trim().toLowerCase();
      resolve(normalized === "y" || normalized === "yes");
    });
  });
}

/**
 * Read all text from stdin (used by `--stdin`).
 */
export async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
  }
  return Buffer.concat(chunks).toString("utf8");
}
