import { z } from "zod";

export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected date in YYYY-MM-DD format");

export const EmailSchema = z.string().trim().email("Expected a valid email address");

export const CurrencyCodeSchema = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.string().regex(/^[A-Z]{3}$/, "Expected 3-letter ISO 4217 currency code (e.g., USD)"));

export const PositiveMoneyStringSchema = z
  .string()
  .trim()
  .refine((v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0;
  }, "Expected a non-negative numeric amount")
  .transform((v) => Number(v).toFixed(2));

export const DiscordSnowflakeSchema = z
  .string()
  .trim()
  .regex(/^\d{15,25}$/, "Expected a numeric Discord snowflake ID (15-25 digits)");

export const DiscordWebhookUrlSchema = z
  .string()
  .trim()
  .url("Expected a valid Discord webhook URL")
  .refine((val) => {
    try {
      const parsed = new URL(val);
      const validHost =
        parsed.hostname === "discord.com" ||
        parsed.hostname === "discordapp.com" ||
        parsed.hostname === "ptb.discord.com" ||
        parsed.hostname === "canary.discord.com";
      return (
        parsed.protocol === "https:" &&
        validHost &&
        /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9._-]+$/.test(parsed.pathname)
      );
    } catch {
      return false;
    }
  }, "Expected an HTTPS Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>)");

export type LogFormat = "text" | "json";

export interface GlobalOptions {
  json: boolean;
  logFormat: LogFormat;
  verbose: boolean;
  quiet: boolean;
  dryRun: boolean;
  config?: string;
}
