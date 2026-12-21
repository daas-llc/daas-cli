import { z } from "zod";
import {
  CurrencyCodeSchema,
  EmailSchema,
  IsoDateSchema,
  PositiveMoneyStringSchema,
} from "./common.js";

export const InvoiceLineItemSchema = z.object({
  name: z.string().trim().min(1, "Line item name is required"),
  unitPrice: PositiveMoneyStringSchema,
  quantity: z.number().finite().positive("Line item quantity must be greater than 0"),
});

export const InvoicePayloadSchema = z.object({
  invoice_number: z.string().trim().min(1, "invoice_number is required"),
  client_name: z.string().trim().optional(),
  client_email: EmailSchema.optional(),
  engagement_id: z.string().trim().optional(),
  milestone_label: z.string().trim().optional(),
  customer_id: z.string().trim().optional(),
  destination_account_id: z.string().trim().optional(),
  invoice_date: IsoDateSchema,
  due_date: IsoDateSchema,
  service_period_start: IsoDateSchema.optional(),
  service_period_end: IsoDateSchema.optional(),
  currency_code: CurrencyCodeSchema.default("USD"),
  payer_memo: z.string().optional(),
  internal_note: z.string().optional(),
  po_number: z.string().optional(),
  cc_emails: z.array(EmailSchema).optional(),
  send_email_option: z.enum(["DontSend", "SendNow"]).optional(),
  line_items: z.array(InvoiceLineItemSchema).min(1, "At least one line_item is required"),
});

export type InvoiceLineItem = z.infer<typeof InvoiceLineItemSchema>;
export type InvoicePayload = z.infer<typeof InvoicePayloadSchema>;

export const MercuryCustomerSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    email: z.string().optional(),
  })
  .passthrough();

export type MercuryCustomer = z.infer<typeof MercuryCustomerSchema>;

export const MercuryInvoiceSchema = z
  .object({
    id: z.string().min(1),
    invoiceNumber: z.string().optional(),
    status: z.string().optional(),
    amount: z.union([z.number(), z.string()]).optional(),
    totalAmount: z.union([z.number(), z.string()]).optional(),
    dueDate: z.string().optional(),
    invoiceDate: z.string().optional(),
    customerId: z.string().optional(),
    slug: z.string().optional(),
  })
  .passthrough();

export type MercuryInvoice = z.infer<typeof MercuryInvoiceSchema>;

export const MercuryPaymentSchema = z
  .object({
    id: z.string().optional(),
    amount: z.union([z.number(), z.string()]).optional(),
    appliedAt: z.string().optional(),
    paymentDate: z.string().optional(),
    source: z.string().optional(),
    type: z.string().optional(),
  })
  .passthrough();

export type MercuryPayment = z.infer<typeof MercuryPaymentSchema>;

export interface CreateInvoiceOptions {
  customerId?: string;
  destinationAccountId?: string;
  sendNow?: boolean;
  enableAchDebit?: boolean;
  enableCard?: boolean;
  useRealAccountNumber?: boolean;
}

export interface LedgerSummary {
  count: number;
  grossInflows: number;
  totalOutflows: number;
  netCashFlow: number;
  recommendedTaxReserve: number;
  revenueCsv: string;
  expenseCsv: string;
}
