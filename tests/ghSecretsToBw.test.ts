import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  attachmentFilenameForPut,
  backupFilename,
  buildBackupPayload,
  buildSummaryNotes,
  bwEncode,
  formatPutNote,
  parsePaginatedEnvironments,
  parseRepoArg,
  putOneOffSecretInBitwarden,
  restoreGitHubSecretsFromBitwarden,
  sanitizeItemName,
} from "../src/core/ghSecretsToBw.js";
import { ValidationError } from "../src/utils/errors.js";

describe("core/ghSecretsToBw pure helpers", () => {
  it("parses valid owner/repo arguments and rejects invalid ones", () => {
    assert.equal(parseRepoArg("daas-llc/treestyletab-chrome"), "daas-llc/treestyletab-chrome");
    assert.equal(
      parseRepoArg("  /daas-llc/treestyletab-chrome/  "),
      "daas-llc/treestyletab-chrome",
    );
    for (const bad of ["", "just-a-repo", "a/b/c", "/"]) {
      assert.throws(() => parseRepoArg(bad), ValidationError);
    }
  });

  it("parses concatenated paginated GitHub environments responses", () => {
    const raw =
      '{"total_count":2,"environments":[{"name":"staging"}]}\n' +
      '{"total_count":2,"environments":[{"name":"production"},{"name":"staging"}]}\n';
    assert.deepEqual(parsePaginatedEnvironments(raw), ["production", "staging"]);
  });

  it("builds deterministic backup filenames and base64-encoded Bitwarden payloads", () => {
    assert.equal(
      backupFilename("daas-llc/treestyletab-chrome"),
      "daas-llc__treestyletab-chrome.secrets.json",
    );
    const encoded = bwEncode({ name: "GitHub Secrets" });
    const decoded = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { name: string };
    assert.deepEqual(decoded, { name: "GitHub Secrets" });
  });

  it("builds backup payload and redacted summary notes without leaking secret values", () => {
    const payload = buildBackupPayload(
      {
        repository: "daas-llc/treestyletab-chrome",
        environments: ["production"],
        repository_secrets: [],
        environment_secrets: { production: [{ name: "CWS_CLIENT_ID" }] },
        repository_variables: { CWS_PUBLISH_MODE: "publish" },
        environment_variables: {},
      },
      {},
      { production: { CWS_CLIENT_ID: "super-secret" } },
      "2026-12-21T23:00:00Z",
    );
    assert.equal(payload.schema_version, 1);
    assert.equal(payload.backed_up_at, "2026-12-21T23:00:00Z");

    const notes = buildSummaryNotes(payload, "daas-llc__treestyletab-chrome.secrets.json");
    assert.ok(notes.includes("daas-llc/treestyletab-chrome"));
    assert.ok(notes.includes("CWS_CLIENT_ID"));
    assert.ok(!notes.includes("super-secret"));
  });

  it("sanitizes --put item names, attachment filenames, and notes", () => {
    assert.equal(sanitizeItemName("  /PAGES_DEPLOY_KEY/  "), "PAGES_DEPLOY_KEY");
    assert.throws(() => sanitizeItemName("   /  "), ValidationError);
    assert.equal(
      attachmentFilenameForPut("daas-llc/daas-llc", "PAGES_DEPLOY_KEY", "/path/to/id_ed25519"),
      "id_ed25519",
    );
    assert.equal(
      attachmentFilenameForPut("dmlause/dmlause.github.io", "deploy.fingerprint"),
      "dmlause__dmlause.github.io__deploy.fingerprint.txt",
    );

    const noteWithValue = formatPutNote("daas-llc/daas-llc", "KEY", "SECRET_CONTENT\n", "note", {
      timestamp: "2026-12-23T17:00:00Z",
    });
    assert.ok(noteWithValue.includes("SECRET_CONTENT"));

    const summaryOnly = formatPutNote("daas-llc/daas-llc", "KEY", null, "note", {
      attachmentName: "id_ed25519",
      timestamp: "2026-12-23T17:00:00Z",
    });
    assert.ok(summaryOnly.includes("Attachment: id_ed25519"));
    assert.ok(!summaryOnly.includes("SECRET_CONTENT"));
  });
});

describe("core/ghSecretsToBw mocked workflows", () => {
  it("supports dry-run --put without invoking Bitwarden", async () => {
    const calls: string[] = [];
    const res = await putOneOffSecretInBitwarden(
      {
        repo: "daas-llc/daas-cli",
        folder: "GitHub Secrets",
        storage: "attachment",
        name: "PAGES_DEPLOY_KEY",
        dryRun: true,
      },
      {
        runner: async (bin, args) => {
          calls.push(`${bin} ${args.join(" ")}`);
          return { status: 0, stdout: "", stderr: "" };
        },
      },
    );
    assert.equal(res.dryRun, true);
    assert.equal(res.itemTitle, "daas-llc/daas-cli/PAGES_DEPLOY_KEY");
    assert.equal(calls.length, 0);
  });

  it("restores secrets from a mocked Bitwarden note body via stdin piping", async () => {
    const setCalls: Array<{ args: readonly string[]; input?: string }> = [];
    const payload = {
      schema_version: 1,
      repository: "daas-llc/daas-cli",
      backed_up_at: "2026-12-24T00:00:00Z",
      repository_secrets: { API_TOKEN: "top-secret-val" },
      environment_secrets: {},
      repository_variables: { MODE: "prod" },
      environment_variables: {},
    };

    const res = await restoreGitHubSecretsFromBitwarden(
      {
        repo: "daas-llc/daas-cli",
        folder: "GitHub Secrets",
        includeVars: true,
        dryRun: false,
      },
      {
        env: { BW_SESSION: "mock-session" },
        confirm: async () => true,
        runner: async (bin, args, opts) => {
          if (bin === "bw" && args[0] === "status") {
            return { status: 0, stdout: JSON.stringify({ status: "unlocked" }), stderr: "" };
          }
          if (bin === "bw" && args[0] === "sync") {
            return { status: 0, stdout: "", stderr: "" };
          }
          if (bin === "bw" && args[0] === "list" && args[1] === "folders") {
            return {
              status: 0,
              stdout: JSON.stringify([{ id: "folder-1", name: "GitHub Secrets" }]),
              stderr: "",
            };
          }
          if (bin === "bw" && args[0] === "list" && args[1] === "items") {
            return {
              status: 0,
              stdout: JSON.stringify([
                {
                  id: "item-1",
                  name: "daas-llc/daas-cli",
                  type: 2,
                  notes: JSON.stringify(payload),
                },
              ]),
              stderr: "",
            };
          }
          if (bin === "gh") {
            setCalls.push({ args, input: opts?.input });
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 1, stdout: "", stderr: `Unexpected call: ${bin} ${args.join(" ")}` };
        },
      },
    );

    assert.equal(res.restoredSecrets, 1);
    assert.equal(res.restoredVariables, 1);
    assert.equal(setCalls[0]?.input, "top-secret-val");
  });
});
