import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type DaasConfig, DaasConfigSchema, type ResolvedConfig } from "../types/index.js";
import { ValidationError } from "./errors.js";
import { assertNotSymlink, writeFileAtomic } from "./fs.js";
import { isPlainObject } from "./jsonStream.js";

export function getXdgConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "daas-cli");
}

export function getXdgDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(base, "daas-cli");
}

export function getGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getXdgConfigDir(env), "config.json");
}

export function getDefaultStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getXdgDataDir(env), "sessions-ledger.json");
}

export function getDefaultNotificationStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getXdgDataDir(env), "mercury-notifications-state.json");
}

export function findLocalConfigPath(cwd: string = process.cwd()): string | undefined {
  for (const name of [".daasrc.json", "daas.config.json"]) {
    const candidate = resolve(cwd, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function readJsonConfigFile(filePath: string): Record<string, unknown> {
  assertNotSymlink(filePath);
  const raw = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ValidationError(
      `Invalid JSON in config file '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
      "Fix the JSON syntax or pass a different file via --config.",
    );
  }
  if (!isPlainObject(parsed)) {
    throw new ValidationError(
      `Config file '${filePath}' must contain a JSON object.`,
      "Wrap configuration keys in `{ ... }`.",
    );
  }
  return parsed;
}

function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    const prev = out[key];
    if (isPlainObject(prev) && isPlainObject(val)) {
      out[key] = deepMerge(prev, val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function parsePositiveIntEnv(key: string, val: string): number {
  const parsed = Number(val);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ValidationError(`Invalid ${key} '${val}'. Expected positive integer.`);
  }
  return parsed;
}

function parsePositiveNumEnv(key: string, val: string): number {
  const parsed = Number(val);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ValidationError(`Invalid ${key} '${val}'. Expected positive number.`);
  }
  return parsed;
}

type EnvTracker = (key: string) => string | undefined;

function readStringMap(
  track: EnvTracker,
  entries: readonly (readonly [field: string, ...envKeys: string[]])[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, ...envKeys] of entries) {
    for (const key of envKeys) {
      const val = track(key);
      if (val) {
        out[field] = val;
        break;
      }
    }
  }
  return out;
}

function readMercuryEnv(track: EnvTracker): Record<string, unknown> {
  const mercury = readStringMap(track, [
    ["binary", "DAAS_MERCURY_BIN", "MERCURY_BIN"],
    ["destinationAccountId", "DAAS_MERCURY_ACCOUNT_ID"],
    ["defaultSendOption", "DAAS_MERCURY_SEND_OPTION"],
    ["exportsDir", "DAAS_MERCURY_EXPORTS_DIR"],
  ]);
  const taxRate = track("DAAS_TAX_RATE");
  if (taxRate !== undefined) {
    const parsed = Number(taxRate);
    if (!Number.isFinite(parsed)) {
      throw new ValidationError(
        `Invalid DAAS_TAX_RATE '${taxRate}'. Expected a decimal between 0 and 0.6.`,
      );
    }
    mercury.defaultTaxRate = parsed;
  }
  return mercury;
}

function readNotificationsEnv(track: EnvTracker): Record<string, unknown> {
  const notifications = readStringMap(track, [
    ["statePath", "DAAS_NOTIFICATION_STATE_PATH"],
    ["webhookSecret", "DAAS_MERCURY_WEBHOOK_SECRET"],
  ]);
  const notifyEvents = track("DAAS_MERCURY_NOTIFY_EVENTS");
  if (notifyEvents) {
    notifications.enabledEvents = notifyEvents
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return notifications;
}

function readSessionsEnv(track: EnvTracker): Record<string, unknown> {
  const sessions = readStringMap(track, [
    ["eventTypeSlug", "DAAS_SESSION_EVENT_SLUG"],
    ["currencyCode", "DAAS_SESSION_CURRENCY"],
    ["invoicePrefix", "DAAS_SESSION_INVOICE_PREFIX"],
    ["sendEmailOption", "DAAS_SESSION_SEND_OPTION"],
    ["statePath", "DAAS_STATE_PATH"],
  ]);
  const eventTypeId = track("DAAS_SESSION_EVENT_TYPE_ID");
  if (eventTypeId !== undefined) {
    sessions.eventTypeId = parsePositiveIntEnv("DAAS_SESSION_EVENT_TYPE_ID", eventTypeId);
  }
  const durationMinutes = track("DAAS_SESSION_DURATION_MINUTES");
  if (durationMinutes !== undefined) {
    sessions.durationMinutes = parsePositiveIntEnv(
      "DAAS_SESSION_DURATION_MINUTES",
      durationMinutes,
    );
  }
  const priceUsd = track("DAAS_SESSION_PRICE_USD");
  if (priceUsd !== undefined) {
    sessions.priceUsd = parsePositiveNumEnv("DAAS_SESSION_PRICE_USD", priceUsd);
  }
  const autoConfirm = track("DAAS_SESSION_AUTO_CONFIRM");
  if (autoConfirm !== undefined) {
    sessions.autoConfirmOnPaid = autoConfirm.toLowerCase() === "true" || autoConfirm === "1";
  }
  return sessions;
}

function readEnvOverrides(env: NodeJS.ProcessEnv): {
  overrides: Record<string, unknown>;
  keysUsed: string[];
} {
  const keysUsed: string[] = [];
  const track: EnvTracker = (key) => {
    const val = env[key]?.trim();
    if (!val) return undefined;
    keysUsed.push(key);
    return val;
  };

  const sections: Record<string, Record<string, unknown>> = {
    mercury: readMercuryEnv(track),
    calcom: readStringMap(track, [
      ["binary", "DAAS_CALCOM_BIN", "CALCOM_BIN"],
      ["username", "DAAS_CALCOM_USERNAME"],
      ["timezone", "DAAS_CALCOM_TIMEZONE"],
      ["webhookSecret", "DAAS_CALCOM_WEBHOOK_SECRET"],
    ]),
    discord: readStringMap(track, [
      ["guildId", "DAAS_DISCORD_GUILD_ID"],
      ["mentionUserId", "DAAS_DISCORD_USER_ID"],
      ["calcomChannelId", "DAAS_DISCORD_CALCOM_CHANNEL_ID"],
      ["calcomWebhookUrl", "DAAS_CALCOM_DISCORD_WEBHOOK_URL"],
      ["mercuryChannelId", "DAAS_DISCORD_MERCURY_CHANNEL_ID"],
      ["mercuryWebhookUrl", "DAAS_MERCURY_DISCORD_WEBHOOK_URL"],
    ]),
    notifications: readNotificationsEnv(track),
    sessions: readSessionsEnv(track),
  };

  const overrides: Record<string, unknown> = {};
  for (const [name, data] of Object.entries(sections)) {
    if (Object.keys(data).length > 0) overrides[name] = data;
  }
  return { overrides, keysUsed };
}

/**
 * Load and validate configuration with strict precedence:
 *   CLI flags (applied by caller) > DAAS_* env vars > local project config > XDG global config > defaults
 */
export function loadConfig(
  options: { customConfigPath?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ResolvedConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const globalPath = getGlobalConfigPath(env);
  const localPath = options.customConfigPath ? undefined : findLocalConfigPath(cwd);
  const customPath = options.customConfigPath ? resolve(cwd, options.customConfigPath) : undefined;

  let merged: Record<string, unknown> = {};

  if (existsSync(globalPath)) {
    merged = deepMerge(merged, readJsonConfigFile(globalPath));
  }

  if (localPath && existsSync(localPath)) {
    merged = deepMerge(merged, readJsonConfigFile(localPath));
  }

  if (customPath) {
    if (!existsSync(customPath)) {
      throw new ValidationError(
        `Config file not found: '${customPath}'.`,
        "Verify the path passed to --config.",
      );
    }
    merged = deepMerge(merged, readJsonConfigFile(customPath));
  }

  const { overrides: envOverrides, keysUsed } = readEnvOverrides(env);
  merged = deepMerge(merged, envOverrides);

  const parsed = DaasConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    throw new ValidationError(
      `Invalid daas-cli configuration: ${details}`,
      "Run `daas config show` or check your config JSON / DAAS_* environment variables.",
    );
  }

  return {
    config: parsed.data,
    sources: {
      globalPath,
      localPath,
      customPath,
      envKeysUsed: keysUsed,
    },
  };
}

/**
 * Save config atomically with 0o600 permissions (owner read/write only).
 */
export function saveConfig(filePath: string, config: DaasConfig): void {
  const validated = DaasConfigSchema.parse(config);
  writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    fileMode: 0o600,
    dirMode: 0o700,
  });
}
