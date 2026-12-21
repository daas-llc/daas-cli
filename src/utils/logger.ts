import pino, { type DestinationStream, type Logger as PinoLogger } from "pino";
import pinoPretty from "pino-pretty";
import type { LogFormat } from "../types/index.js";
import { redactString, redactValue } from "./redact.js";

export { redactString, redactValue };

export interface LoggerConfig {
  format?: LogFormat;
  verbose?: boolean;
  quiet?: boolean;
  json?: boolean;
  colorize?: boolean;
  destination?: DestinationStream;
}

const PINO_REDACT_PATHS = [
  "token",
  "secret",
  "password",
  "apiKey",
  "api_key",
  "authorization",
  "bearer",
  "webhookUrl",
  "calcomWebhookUrl",
  "mercuryWebhookUrl",
  "webhookSecret",
  "*.token",
  "*.secret",
  "*.password",
  "*.apiKey",
  "*.api_key",
  "*.authorization",
  "*.webhookUrl",
  "*.calcomWebhookUrl",
  "*.mercuryWebhookUrl",
  "*.webhookSecret",
];

function resolveLevel(opts: LoggerConfig): pino.LevelWithSilent {
  if (opts.verbose) return "debug";
  if (opts.quiet) return "error";
  if (opts.json) return "warn";
  return "info";
}

function buildDestination(format: LogFormat, opts: LoggerConfig): DestinationStream {
  if (opts.destination) return opts.destination;
  if (format === "json") {
    return pino.destination({ dest: 2, sync: true });
  }
  const colorize = opts.colorize ?? Boolean(process.stderr.isTTY && !process.env.NO_COLOR);
  return pinoPretty({
    destination: 2,
    sync: true,
    colorize,
    ignore: "pid,hostname",
    translateTime: "HH:MM:ss",
    // Color psychology: green = good/safe, yellow = caution/warning, red = bad/dangerous
    customColors: "trace:gray,debug:cyan,info:green,warn:yellow,error:red,fatal:red",
    singleLine: true,
  });
}

function createPinoInstance(opts: LoggerConfig = {}): PinoLogger {
  const format: LogFormat = opts.format ?? "text";
  const level = resolveLevel(opts);
  const destination = buildDestination(format, opts);

  return pino(
    {
      level,
      redact: {
        paths: PINO_REDACT_PATHS,
        censor: "[REDACTED]",
      },
      hooks: {
        logMethod(inputArgs, method) {
          const sanitized = inputArgs.map((arg) =>
            typeof arg === "string" ? redactString(arg) : redactValue(arg),
          ) as Parameters<typeof method>;
          method.apply(this, sanitized);
        },
      },
    },
    destination,
  );
}

/**
 * Centralized Pino logger used across the entire CLI.
 * Defaults to colorized plain-text output on stderr; switch to structured JSON
 * logs with `--log-format json`.
 */
export let logger: PinoLogger = createPinoInstance();

export function configureLogger(opts: LoggerConfig = {}): PinoLogger {
  logger = createPinoInstance(opts);
  return logger;
}

/**
 * Create an isolated logger instance (primarily for unit tests).
 */
export function createLogger(opts: LoggerConfig = {}): PinoLogger {
  return createPinoInstance(opts);
}
