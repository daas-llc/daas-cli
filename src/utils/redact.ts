const SECRET_KEY_RE =
  /token|secret|password|passwd|apikey|api_key|api-key|authorization|bearer|credential|cookie|privatekey|private_key|webhookurl|webhook_url/i;

const SECRET_TEXT_PATTERNS: readonly RegExp[] = [
  /(Bearer\s+)[a-z0-9._~+/=-]{8,}/gi,
  /(cal_(?:live|test)_[a-z0-9_-]{6,})/gi,
  /(secret-token:[a-z0-9_-]{6,})/gi,
  /(mercury_[a-z0-9_-]{6,})/gi,
  /(https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/)[a-z0-9._-]+/gi,
  /((?:token|secret|password|api[_-]?key)\s*[:=]\s*["']?)[^\s"',;}]+/gi,
];

const REDACTED = "[REDACTED]";

export function redactString(input: string): string {
  let out = input;
  for (const pattern of SECRET_TEXT_PATTERNS) {
    out = out.replace(pattern, (_match, prefix: string | undefined) => {
      if (
        prefix &&
        (prefix.includes("=") ||
          prefix.includes(":") ||
          /Bearer\s+/i.test(prefix) ||
          /\/webhooks\/\d+\/$/i.test(prefix))
      ) {
        return `${prefix}${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return out;
}

export function redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return redactString(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = SECRET_KEY_RE.test(key) ? REDACTED : redactValue(val, seen);
  }
  return out;
}

export function maskSensitiveNumber(value: unknown, showFull = false): string {
  const str = typeof value === "string" ? value.trim() : "";
  if (!str) return "-";
  if (showFull || str.length <= 4) return str;
  return `••••${str.slice(-4)}`;
}

export function formatUsd(value: unknown): string {
  const num = typeof value === "number" ? value : Number(value ?? 0);
  if (!Number.isFinite(num)) return "$0.00";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(num);
}

/**
 * Escapes a CSV cell and neutralizes spreadsheet formula injection prefixes.
 */
export function csvEscape(value: unknown): string {
  let s = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}
