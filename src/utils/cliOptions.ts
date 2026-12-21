import type { Command } from "commander";
import type { GlobalOptions, LogFormat } from "../types/index.js";
import { ValidationError } from "./errors.js";

function parseLogFormat(raw: string | undefined): LogFormat {
  if (!raw) return "text";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "text" || normalized === "json") {
    return normalized;
  }
  throw new ValidationError(`Invalid --log-format '${raw}'. Expected 'text' or 'json'.`);
}

/**
 * Read global flags from the entire Commander parent chain so flags work
 * whether passed before or after subcommands (e.g., `daas --log-format json sessions sync`
 * OR `daas sessions sync --log-format json`).
 */
export function getGlobalOptions(cmd: Command): GlobalOptions {
  let json = false;
  let logFormat: LogFormat = "text";
  let logFormatSet = false;
  let verbose = false;
  let quiet = false;
  let dryRun = false;
  let config: string | undefined;

  let current: Command | null = cmd;
  while (current) {
    const o = current.opts<Partial<GlobalOptions & { logFormat?: string }>>();
    if (o.json) json = true;
    if (o.logFormat !== undefined && !logFormatSet) {
      logFormat = parseLogFormat(o.logFormat);
      logFormatSet = true;
    }
    if (o.verbose) verbose = true;
    if (o.quiet) quiet = true;
    if (o.dryRun) dryRun = true;
    if (o.config !== undefined && config === undefined) {
      config = o.config;
    }
    current = current.parent;
  }

  return { json, logFormat, verbose, quiet, dryRun, config };
}

/**
 * Attach global flags (without default values so parent flags are never clobbered)
 * recursively across the entire command tree.
 */
export function attachGlobalOptions(cmd: Command): void {
  const existing = new Set(cmd.options.map((o) => o.long));
  if (!existing.has("--json")) {
    cmd.option("--json", "Output machine-readable JSON data to stdout");
  }
  if (!existing.has("--log-format")) {
    cmd.option("--log-format <format>", "Log output format: text (default, colored) or json");
  }
  if (!existing.has("--verbose")) {
    cmd.option("-v, --verbose", "Enable debug logging to stderr");
  }
  if (!existing.has("--quiet")) {
    cmd.option("-q, --quiet", "Suppress non-error logs on stderr");
  }
  if (!existing.has("--dry-run")) {
    cmd.option("--dry-run", "Simulate operations without making external changes");
  }
  if (!existing.has("--config")) {
    cmd.option("--config <path>", "Path to a custom config JSON file");
  }
  for (const sub of cmd.commands) {
    attachGlobalOptions(sub);
  }
}
