import { z } from "zod";
import { CurrencyCodeSchema, DiscordSnowflakeSchema, DiscordWebhookUrlSchema } from "./common.js";

export const MercuryConfigSchema = z.object({
  binary: z.string().min(1).optional(),
  destinationAccountId: z.string().min(1).optional(),
  defaultSendOption: z.enum(["DontSend", "SendNow"]).default("DontSend"),
  defaultTaxRate: z.number().min(0).max(0.6).default(0.3),
  exportsDir: z.string().min(1).default("./mercury-exports"),
});

export const CalcomConfigSchema = z.object({
  binary: z.string().min(1).optional(),
  username: z.string().min(1).optional(),
  timezone: z.string().min(1).default("America/Chicago"),
  webhookSecret: z.string().min(1).optional(),
});

export const SessionInvoicingConfigSchema = z.object({
  eventTypeId: z.number().int().positive().optional(),
  eventTypeSlug: z.string().min(1).optional(),
  durationMinutes: z.number().int().positive().default(60),
  priceUsd: z.number().positive().default(250),
  currencyCode: CurrencyCodeSchema.default("USD"),
  dueDaysBeforeSession: z.number().int().min(0).max(365).default(1),
  defaultDueDaysFromNow: z.number().int().min(0).max(365).default(7),
  invoicePrefix: z
    .string()
    .regex(/^[A-Z0-9-]+$/, "invoicePrefix may only contain uppercase letters, digits, and hyphens")
    .default("DAAS-SESS"),
  sendEmailOption: z.enum(["DontSend", "SendNow"]).default("DontSend"),
  autoConfirmOnPaid: z.boolean().default(true),
  lineItemPrefix: z.string().min(1).default("60-Minute Working Session"),
  payerMemo: z.string().optional(),
  statePath: z.string().min(1).optional(),
});

export const DiscordConfigSchema = z.object({
  guildId: DiscordSnowflakeSchema.optional(),
  mentionUserId: DiscordSnowflakeSchema.optional(),
  calcomChannelId: DiscordSnowflakeSchema.optional(),
  calcomWebhookUrl: DiscordWebhookUrlSchema.optional(),
  mercuryChannelId: DiscordSnowflakeSchema.optional(),
  mercuryWebhookUrl: DiscordWebhookUrlSchema.optional(),
});

export const MercuryNotificationsConfigSchema = z.object({
  enabledEvents: z.array(z.string().trim().min(1)).default(["invoice.sent", "invoice.paid"]),
  statePath: z.string().min(1).optional(),
  webhookSecret: z.string().min(1).optional(),
});

export const DaasConfigSchema = z.object({
  mercury: MercuryConfigSchema.default({
    defaultSendOption: "DontSend",
    defaultTaxRate: 0.3,
    exportsDir: "./mercury-exports",
  }),
  calcom: CalcomConfigSchema.default({ timezone: "America/Chicago" }),
  discord: DiscordConfigSchema.default({}),
  notifications: MercuryNotificationsConfigSchema.default({
    enabledEvents: ["invoice.sent", "invoice.paid"],
  }),
  sessions: SessionInvoicingConfigSchema.default({
    durationMinutes: 60,
    priceUsd: 250,
    currencyCode: "USD",
    dueDaysBeforeSession: 1,
    defaultDueDaysFromNow: 7,
    invoicePrefix: "DAAS-SESS",
    sendEmailOption: "DontSend",
    autoConfirmOnPaid: true,
    lineItemPrefix: "60-Minute Working Session",
  }),
});

export type DaasConfig = z.infer<typeof DaasConfigSchema>;
export type MercuryConfig = z.infer<typeof MercuryConfigSchema>;
export type CalcomConfig = z.infer<typeof CalcomConfigSchema>;
export type DiscordConfig = z.infer<typeof DiscordConfigSchema>;
export type MercuryNotificationsConfig = z.infer<typeof MercuryNotificationsConfigSchema>;
export type SessionInvoicingConfig = z.infer<typeof SessionInvoicingConfigSchema>;

export interface ResolvedConfig {
  config: DaasConfig;
  sources: {
    globalPath: string;
    localPath?: string;
    customPath?: string;
    envKeysUsed: string[];
  };
}
