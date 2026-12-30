# Security Policy (`@daas-llc/cli`)

## Reporting a Vulnerability

If you discover a security vulnerability in `@daas-llc/cli`, email **contact@daas.llc** with details and steps to reproduce. Do not open a public GitHub issue for security reports.

## Security Model

- **Minimal Runtime Dependencies:** Only `commander`, `zod`, `pino`, and `pino-pretty`. Authentication is delegated to official vendor CLIs (`mercury`, `calcom`, `gh`, `bw`).
- **No Shell Execution:** All external CLI calls use `execFile` / `spawnSync` with explicit argument arrays, `shell: false`, and timeouts.
- **No Stored Credentials:** Never stores or logs hardcoded API tokens, webhook URLs, bank account numbers, or passwords.
- **Log Redaction:** Logger output redacts keys matching `token`, `secret`, `password`, `apiKey`, `authorization`, `bearer`, `cookie`, and known secret patterns.
- **Account Masking:** Account and routing numbers are masked by default unless explicitly requested.
- **CSV Formula Neutralization:** Exported CSVs neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`).
- **Safe File Writes:** Config files, session ledgers, and exported CSVs are written atomically with `0700` directories, `0600` file permissions, and path-traversal/symlink checks.
- **Safe Defaults:** Invoices default to ACH (`$0` fee) and `DontSend` draft mode; mutating commands support `--dry-run`.
- **Staged Publishing + 2FA:** Releases run from protected `main` with `package-manager-cache: false`: staged keyless via npm Trusted Publishing (OIDC, `npm stage publish`), then approved with 2FA OTP via `step-security/wait-for-secrets` (`npm stage approve --otp`).
