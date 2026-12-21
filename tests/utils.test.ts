import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, it } from "vitest";
import { loadConfig, saveConfig } from "../src/utils/config.js";
import {
  AuthOrPlanError,
  ExitCode,
  formatError,
  getExitCode,
  ValidationError,
} from "../src/utils/errors.js";
import { resolveSafePath, writeFileAtomic } from "../src/utils/fs.js";
import { parseJsonRecords } from "../src/utils/jsonStream.js";
import { createLogger } from "../src/utils/logger.js";
import { csvEscape, maskSensitiveNumber } from "../src/utils/redact.js";

describe("utils/jsonStream", () => {
  it("handles Mercury 'No results.' and whitespace", () => {
    assert.deepEqual(parseJsonRecords("No results.\n"), []);
    assert.deepEqual(parseJsonRecords("   "), []);
  });

  it("parses concatenated multi-line JSON objects from Mercury CLI", () => {
    const raw = `{"id":"tx1","amount":100}\n{\n  "id": "tx2",\n  "note": "hello {world}"\n}\n`;
    const records = parseJsonRecords(raw);
    assert.equal(records.length, 2);
    assert.equal(records[0]?.id, "tx1");
    assert.equal(records[1]?.note, "hello {world}");
  });

  it("unwraps nested Cal.com API envelopes (data.bookings)", () => {
    const raw = JSON.stringify({ status: "success", data: { bookings: [{ uid: "b1" }] } });
    const records = parseJsonRecords(raw);
    assert.deepEqual(records, [{ uid: "b1" }]);
  });
});

describe("utils/redact", () => {
  it("masks bank account numbers by default", () => {
    assert.equal(maskSensitiveNumber("123456789784", false), "••••9784");
    assert.equal(maskSensitiveNumber("123456789784", true), "123456789784");
    assert.equal(maskSensitiveNumber(undefined), "-");
  });

  it("escapes commas, quotes, and neutralizes CSV formula injection", () => {
    assert.equal(csvEscape("=SUM(A1:A2)"), "'=SUM(A1:A2)");
    assert.equal(csvEscape("+cmd|' /C calc'!A0"), "'+cmd|' /C calc'!A0");
    assert.equal(csvEscape('Acme, "LLC"'), '"Acme, ""LLC"""');
  });
});

describe("utils/logger (Pino)", () => {
  it("emits JSON logs and redacts sensitive keys and bearer/api tokens", () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString("utf8"));
        cb();
      },
    });
    const log = createLogger({ format: "json", verbose: true, destination: sink });
    log.info(
      { apiKey: "secret-123", safe: "ok" },
      "Token is cal_live_abcdef12345 and Bearer abcdefghijkl",
    );
    const out = lines.join("");
    assert.ok(!out.includes("secret-123"));
    assert.ok(!out.includes("cal_live_abcdef12345"));
    assert.ok(!out.includes("abcdefghijkl"));
    const parsed = JSON.parse(out.trim()) as { apiKey?: string; safe?: string; level?: number };
    assert.equal(parsed.apiKey, "[REDACTED]");
    assert.equal(parsed.safe, "ok");
    assert.equal(parsed.level, 30);
  });
});

describe("utils/errors", () => {
  it("maps error classes to standard exit codes and hides stacks unless verbose", () => {
    const err = new ValidationError("Bad input", "Try --help");
    assert.equal(getExitCode(err), ExitCode.USAGE);
    assert.equal(getExitCode(new AuthOrPlanError("Unauthorized")), ExitCode.USAGE);

    const concise = formatError(err, false);
    assert.ok(concise.includes("Bad input"));
    assert.ok(concise.includes("Try --help"));
    assert.ok(!concise.includes("at "));

    const verbose = formatError(err, true);
    assert.ok(verbose.includes("ValidationError"));
  });
});

describe("utils/fs path traversal & atomic writes", () => {
  it("blocks path traversal and symlink escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "daas-fs-"));
    const outside = mkdtempSync(join(tmpdir(), "daas-out-"));
    try {
      const safe = resolveSafePath("report.csv", dir);
      assert.equal(safe, join(dir, "report.csv"));

      assert.throws(() => resolveSafePath("../escape.csv", dir), ValidationError);

      const linkPath = join(dir, "evil-link");
      symlinkSync(outside, linkPath);
      assert.throws(() => resolveSafePath("evil-link", dir), ValidationError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("writes files atomically with 0600 permissions", () => {
    const dir = mkdtempSync(join(tmpdir(), "daas-atomic-"));
    try {
      const target = join(dir, "nested", "state.json");
      writeFileAtomic(target, '{"ok":true}\n', { fileMode: 0o600, dirMode: 0o700 });
      const mode = statSync(target).mode & 0o777;
      assert.equal(mode, 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("utils/config precedence", () => {
  it("applies env > local > global > defaults", () => {
    const root = mkdtempSync(join(tmpdir(), "daas-cfg-"));
    const xdg = join(root, "xdg");
    const project = join(root, "project");
    try {
      saveConfig(join(xdg, "daas-cli", "config.json"), {
        mercury: {
          defaultSendOption: "DontSend",
          defaultTaxRate: 0.25,
          exportsDir: "./global-exp",
        },
        calcom: { username: "global-user", timezone: "America/Chicago" },
        discord: {
          guildId: "111111111111111111",
          calcomChannelId: "222222222222222222",
          mercuryChannelId: "333333333333333333",
        },
        notifications: {
          enabledEvents: ["invoice.sent", "invoice.paid"],
        },
        sessions: {
          durationMinutes: 60,
          priceUsd: 150,
          currencyCode: "USD",
          dueDaysBeforeSession: 1,
          defaultDueDaysFromNow: 7,
          invoicePrefix: "GLB",
          sendEmailOption: "DontSend",
          autoConfirmOnPaid: true,
          lineItemPrefix: "Global Session",
        },
      });

      writeFileAtomic(
        join(project, ".daasrc.json"),
        JSON.stringify({
          mercury: { defaultTaxRate: 0.35 },
          sessions: { priceUsd: 200, eventTypeSlug: "strategy-60" },
        }),
      );

      const resolved = loadConfig({
        cwd: project,
        env: {
          XDG_CONFIG_HOME: xdg,
          DAAS_SESSION_PRICE_USD: "325",
        },
      });

      assert.equal(resolved.config.calcom.username, "global-user");
      assert.equal(resolved.config.mercury.defaultTaxRate, 0.35);
      assert.equal(resolved.config.sessions.eventTypeSlug, "strategy-60");
      assert.equal(resolved.config.sessions.priceUsd, 325);
      assert.ok(resolved.sources.envKeysUsed.includes("DAAS_SESSION_PRICE_USD"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
