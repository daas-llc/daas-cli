/**
 * Parses CLI JSON output that may be:
 *  - Empty or "No results."
 *  - A single JSON array ([{...}, {...}])
 *  - A single JSON object ({...}, possibly wrapping accounts/transactions/items/data/bookings/eventTypes)
 *  - Concatenated multi-line JSON objects emitted by Mercury CLI ({...}\n{...})
 */
function stepStringChar(ch: string, escaped: boolean): { inString: boolean; escaped: boolean } {
  if (escaped) return { inString: true, escaped: false };
  if (ch === "\\") return { inString: true, escaped: true };
  if (ch === '"') return { inString: false, escaped: false };
  return { inString: true, escaped: false };
}

interface ScanState {
  depth: number;
  inString: boolean;
  escaped: boolean;
  start: number;
}

function advanceScan(
  state: ScanState,
  ch: string,
  index: number,
  text: string,
  records: Record<string, unknown>[],
): void {
  if (state.inString) {
    ({ inString: state.inString, escaped: state.escaped } = stepStringChar(ch, state.escaped));
    return;
  }
  if (ch === '"') {
    state.inString = true;
    return;
  }
  if (ch === "{") {
    if (state.depth === 0) state.start = index;
    state.depth += 1;
    return;
  }
  if (ch === "}") {
    state.depth -= 1;
    if (state.depth === 0 && state.start !== -1) {
      const obj: unknown = JSON.parse(text.slice(state.start, index + 1));
      if (isPlainObject(obj)) records.push(obj);
      state.start = -1;
    }
  }
}

function extractBalancedJsonObjects(text: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  const state: ScanState = { depth: 0, inString: false, escaped: false, start: -1 };
  for (let i = 0; i < text.length; i += 1) {
    advanceScan(state, text[i] ?? "", i, text, records);
  }
  return records;
}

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

  return extractBalancedJsonObjects(trimmed);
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
