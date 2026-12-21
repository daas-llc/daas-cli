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

function readEnvOverrides(env: NodeJS.ProcessEnv): {
  overrides: Record<string, unknown>;
  keysUsed: string[];
} {
  const keysUsed: string[] = [];
  const mercury: Record<string, unknown> = {};
  const calcom: Record<string, unknown> = {};
  const discord: Record<string, unknown> = {};
  const notifications: Record<string, unknown> = {};
  const sessions: Record<string, unknown> = {};

  const track = (key: string): string | undefined => {
    const val = env[key]?.trim();
    if (val) {
      keysUsed.push(key);
      return val;
    }
    return undefined;
  };

  const mercuryBin = track("DAAS_MERCURY_BIN") ?? track("MERCURY_BIN");
  if (mercuryBin) mercury.binary = mercuryBin;

  const destAcct = track("DAAS_MERCURY_ACCOUNT_ID");
  if (destAcct) mercury.destinationAccountId = destAcct;

  const mercurySend = track("DAAS_MERCURY_SEND_OPTION");
  if (mercurySend) mercury.defaultSendOption = mercurySend;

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

  const exportsDir = track("DAAS_MERCURY_EXPORTS_DIR");
  if (exportsDir) mercury.exportsDir = exportsDir;

  const calcomBin = track("DAAS_CALCOM_BIN") ?? track("CALCOM_BIN");
  if (calcomBin) calcom.binary = calcomBin;

  const calcomUser = track("DAAS_CALCOM_USERNAME");
  if (calcomUser) calcom.username = calcomUser;

  const calcomTimezone = track("DAAS_CALCOM_TIMEZONE");
  if (calcomTimezone) calcom.timezone = calcomTimezone;

  const calcomWebhookSecret = track("DAAS_CALCOM_WEBHOOK_SECRET");
  if (calcomWebhookSecret) calcom.webhookSecret = calcomWebhookSecret;

  const discordGuildId = track("DAAS_DISCORD_GUILD_ID");
  if (discordGuildId) discord.guildId = discordGuildId;

  const discordUserId = track("DAAS_DISCORD_USER_ID");
  if (discordUserId) discord.mentionUserId = discordUserId;

  const discordCalcomChannel = track("DAAS_DISCORD_CALCOM_CHANNEL_ID");
  if (discordCalcomChannel) discord.calcomChannelId = discordCalcomChannel;

  const discordCalcomWebhook = track("DAAS_CALCOM_DISCORD_WEBHOOK_URL");
  if (discordCalcomWebhook) discord.calcomWebhookUrl = discordCalcomWebhook;

  const discordMercuryChannel = track("DAAS_DISCORD_MERCURY_CHANNEL_ID");
  if (discordMercuryChannel) discord.mercuryChannelId = discordMercuryChannel;

  const discordMercuryWebhook = track("DAAS_MERCURY_DISCORD_WEBHOOK_URL");
  if (discordMercuryWebhook) discord.mercuryWebhookUrl = discordMercuryWebhook;

  const notifyEvents = track("DAAS_MERCURY_NOTIFY_EVENTS");
  if (notifyEvents) {
    notifications.enabledEvents = notifyEvents
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const notifyStatePath = track("DAAS_NOTIFICATION_STATE_PATH");
  if (notifyStatePath) notifications.statePath = notifyStatePath;

  const mercuryWebhookSecret = track("DAAS_MERCURY_WEBHOOK_SECRET");
  if (mercuryWebhookSecret) notifications.webhookSecret = mercuryWebhookSecret;

  const eventTypeId = track("DAAS_SESSION_EVENT_TYPE_ID");
  if (eventTypeId !== undefined) {
    const parsed = Number(eventTypeId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new ValidationError(
        `Invalid DAAS_SESSION_EVENT_TYPE_ID '${eventTypeId}'. Expected positive integer.`,
      );
    }
    sessions.eventTypeId = parsed;
  }

  const eventTypeSlug = track("DAAS_SESSION_EVENT_SLUG");
  if (eventTypeSlug) sessions.eventTypeSlug = eventTypeSlug;

  const durationMinutes = track("DAAS_SESSION_DURATION_MINUTES");
  if (durationMinutes !== undefined) {
    const parsed = Number(durationMinutes);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new ValidationError(`Invalid DAAS_SESSION_DURATION_MINUTES '${durationMinutes}'.`);
    }
    sessions.durationMinutes = parsed;
  }

  const priceUsd = track("DAAS_SESSION_PRICE_USD");
  if (priceUsd !== undefined) {
    const parsed = Number(priceUsd);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new ValidationError(
        `Invalid DAAS_SESSION_PRICE_USD '${priceUsd}'. Expected positive number.`,
      );
    }
    sessions.priceUsd = parsed;
  }

  const currency = track("DAAS_SESSION_CURRENCY");
  if (currency) sessions.currencyCode = currency;

  const invoicePrefix = track("DAAS_SESSION_INVOICE_PREFIX");
  if (invoicePrefix) sessions.invoicePrefix = invoicePrefix;

  const sendOpt = track("DAAS_SESSION_SEND_OPTION");
  if (sendOpt) sessions.sendEmailOption = sendOpt;

  const autoConfirm = track("DAAS_SESSION_AUTO_CONFIRM");
  if (autoConfirm !== undefined) {
    sessions.autoConfirmOnPaid = autoConfirm.toLowerCase() === "true" || autoConfirm === "1";
  }

  const statePath = track("DAAS_STATE_PATH");
  if (statePath) sessions.statePath = statePath;

  const overrides: Record<string, unknown> = {};
  if (Object.keys(mercury).length > 0) overrides.mercury = mercury;
  if (Object.keys(calcom).length > 0) overrides.calcom = calcom;
  if (Object.keys(discord).length > 0) overrides.discord = discord;
  if (Object.keys(notifications).length > 0) overrides.notifications = notifications;
  if (Object.keys(sessions).length > 0) overrides.sessions = sessions;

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
