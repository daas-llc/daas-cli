/**
 * Parses CLI JSON output that may be:
 *  - Empty or "No results."
 *  - A single JSON array ([{...}, {...}])
 *  - A single JSON object ({...}, possibly wrapping accounts/transactions/items/data/bookings/eventTypes)
 *  - Concatenated multi-line JSON objects emitted by Mercury CLI ({...}\n{...})
 */
export function parseJsonRecords(raw: string): Record<string, unknown>[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "No results.") {
    return [];
  }

  // Fast path: valid single JSON document (array or object)
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return unwrapJsonValue(parsed);
  } catch {
    // Fall through to streaming balanced-brace parser
  }

  const records: Record<string, unknown>[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        const slice = trimmed.slice(start, i + 1);
        const obj: unknown = JSON.parse(slice);
        if (isPlainObject(obj)) {
          records.push(obj);
        }
        start = -1;
      }
    }
  }

  return records;
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "No results.") {
    return null;
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (isPlainObject(parsed)) {
    return parsed;
  }
  return null;
}

function unwrapJsonValue(parsed: unknown): Record<string, unknown>[] {
  if (Array.isArray(parsed)) {
    return parsed.filter((item): item is Record<string, unknown> => isPlainObject(item));
  }
  if (isPlainObject(parsed)) {
    for (const key of [
      "transactions",
      "accounts",
      "customers",
      "invoices",
      "payments",
      "bookings",
      "eventTypes",
      "webhooks",
      "items",
      "data",
    ]) {
      const nested = parsed[key];
      if (Array.isArray(nested)) {
        return nested.filter((item): item is Record<string, unknown> => isPlainObject(item));
      }
      if (key === "data" && isPlainObject(nested)) {
        return unwrapJsonValue(nested);
      }
    }
    return [parsed];
  }
  return [];
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
