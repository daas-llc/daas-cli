import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, it } from "vitest";

const BIN_PATH = resolve(process.cwd(), "bin/daas.js");

function runDaas(args: string[]) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: "utf8",
    shell: false,
    timeout: 10_000,
  });
}

describe("daas CLI integration", () => {
  it("prints root help listing all value-add command groups and --log-format", () => {
    const res = runDaas(["--help"]);
    assert.equal(res.status, 0);
    for (const cmd of ["sessions", "mercury", "calcom", "gh-secrets-to-bw", "config"]) {
      assert.ok(res.stdout.includes(cmd), `Expected help to list '${cmd}'`);
    }
    assert.ok(res.stdout.includes("--json"));
    assert.ok(res.stdout.includes("--log-format"));
    assert.ok(res.stdout.includes("--dry-run"));
    assert.ok(res.stdout.includes("--config"));
  });

  it("prints version on -V / --version", () => {
    const res = runDaas(["--version"]);
    assert.equal(res.status, 0);
    assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+$/);
  });

  it("returns exit code 2 for unknown command", () => {
    const res = runDaas(["nonexistent-command"]);
    assert.equal(res.status, 2);
    assert.ok(res.stderr.includes("unknown command"));
  });

  it("supports --json on config path with clean stdout", () => {
    const res = runDaas(["config", "path", "--json"]);
    assert.equal(res.status, 0);
    const parsed = JSON.parse(res.stdout) as { globalConfigPath?: string; statePath?: string };
    assert.ok(parsed.globalConfigPath?.includes("daas-cli"));
    assert.ok(parsed.statePath?.includes("sessions-ledger.json"));
  });

  it("supports --json before subcommand with no hardcoded Discord IDs", () => {
    const res = runDaas(["--json", "config", "show"]);
    assert.equal(res.status, 0);
    const parsed = JSON.parse(res.stdout) as {
      config?: {
        sessions?: { durationMinutes?: number };
        discord?: { guildId?: string; calcomChannelId?: string; mercuryChannelId?: string };
      };
    };
    assert.equal(parsed.config?.sessions?.durationMinutes, 60);
    assert.equal(parsed.config?.discord?.guildId, undefined);
    assert.equal(parsed.config?.discord?.calcomChannelId, undefined);
    assert.equal(parsed.config?.discord?.mercuryChannelId, undefined);
  });

  it("outputs structured JSON Pino logs when --log-format json is set", () => {
    const res = runDaas([
      "--log-format",
      "json",
      "gh-secrets-to-bw",
      "daas-llc/daas-cli",
      "--put",
      "TEST_KEY",
      "--dry-run",
    ]);
    assert.equal(res.status, 0);
    const line = res.stderr.trim().split("\n").at(-1) ?? "";
    const parsed = JSON.parse(line) as { level?: number; msg?: string };
    assert.equal(parsed.level, 30);
    assert.ok(parsed.msg?.includes("DRY-RUN"));
  });

  it("exposes pruned value-add calcom and mercury commands in dry-run", () => {
    const calDry = runDaas([
      "calcom",
      "setup-discord-webhook",
      "--webhook-url",
      "https://discord.com/api/webhooks/123456789012345678/secretTok123",
      "--mention-user-id",
      "987654321098765432",
      "--dry-run",
      "--json",
    ]);
    assert.equal(calDry.status, 0);
    assert.ok(!calDry.stdout.includes("secretTok123"));

    const notifyEvents = runDaas(["mercury", "notify-events", "--json"]);
    assert.equal(notifyEvents.status, 0);
    const parsed = JSON.parse(notifyEvents.stdout) as {
      enabledEvents?: string[];
      targetChannelUrl?: string;
    };
    assert.deepEqual(parsed.enabledEvents, ["invoice.sent", "invoice.paid"]);
    assert.equal(parsed.targetChannelUrl, "your Discord channel");
  });
});
