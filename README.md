# `daas-cli` (`@daas-llc/cli`)

Local-first CLI that connects **Mercury**, **Cal.com**, **Discord**, **GitHub**, and **Bitwarden** for common developer and business workflows—without storing API keys or credentials in the repo.

Built with strict TypeScript, Commander, Zod, and Pino. Authentication stays with each vendor's official CLI (`mercury`, `calcom`, `gh`, `bw`).

## Install

Requires **Node.js >= 24**.

```bash
# npm
npm install -g @daas-llc/cli

# pnpm
pnpm add -g @daas-llc/cli

# yarn
yarn global add @daas-llc/cli

# bun
bun add -g @daas-llc/cli

# Run without installing globally
npx @daas-llc/cli --help
```

### Vendor CLI Prerequisites

Install and sign in only to the CLIs for the commands you use:

- **Mercury:** `mercury login`
- **Cal.com:** `npm install -g @calcom/cli && calcom login`
- **GitHub & Bitwarden** (for `gh-secrets-to-bw`): `gh auth login`, `bw login`

## Commands

| Command                 | Purpose                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `daas sessions`         | Sync Cal.com paid bookings to Mercury ACH invoices and auto-confirm once paid (idempotent local ledger).          |
| `daas mercury`          | Zod-validated invoice creation (`DontSend` default), formula-safe CSV ledger exports, and Discord invoice alerts. |
| `daas calcom`           | Cal.com → Discord webhook setup and local plain-English webhook bridge with optional auto-invoicing.              |
| `daas gh-secrets-to-bw` | Back up and restore GitHub Actions secrets and variables to/from Bitwarden.                                       |
| `daas config`           | Initialize (`0600` perms), inspect, and locate effective configuration.                                           |

### `daas sessions`

Automates Cal.com booking → Mercury ACH invoicing (`$0` fee) → auto-confirmation using a local ledger (`~/.local/share/daas-cli/sessions-ledger.json`, mode `0600`):

```bash
daas sessions sync --dry-run
daas sessions sync --price 250 --event-slug 60min --destination-account-id <ACCT_ID>
daas sessions reconcile
daas sessions status --json
daas sessions invoice <bookingUid> --price 300 --send-now
daas sessions cancel <bookingUid> --reason "Client requested cancellation"
```

### `daas mercury`

Use `mercury` directly for standard CRUD; use `daas mercury` for validated invoicing, exports, and alerts:

```bash
daas mercury create-invoice --payload invoice.json --dry-run
daas mercury sync-ledger --start 2026-12-01 --end 2026-12-31 --out-dir ./mercury-exports
daas mercury notify-events --json
daas mercury notify-invoices --seed
daas mercury notify-invoices --dry-run
daas mercury webhook-serve --port 8787 --reconcile-invoices
```

### `daas calcom`

Use `calcom` directly for standard CRUD; use `daas calcom` for Discord notifications and webhook bridging:

```bash
daas calcom setup-discord-webhook --dry-run
daas calcom setup-discord-webhook --mention-user-id <DISCORD_USER_ID> --test-ping
daas calcom webhook-serve --port 8788 --timezone America/Chicago
daas calcom webhook-serve --port 8788 --auto-invoice
```

For a scheduled local sync on macOS, copy [`templates/llc.daas.sessions-sync.plist`](./templates/llc.daas.sessions-sync.plist), replace the placeholder paths with your own, and load it via `launchctl`.

### `daas gh-secrets-to-bw`

Back up or restore GitHub Actions secrets and variables with Bitwarden (hidden stdin prompts, `0700` temp dirs):

```bash
daas gh-secrets-to-bw owner/repo --dry-run
daas gh-secrets-to-bw owner/repo --restore --dry-run
daas gh-secrets-to-bw owner/repo --put DEPLOY_KEY --file ~/.ssh/id_ed25519
```

### `daas config`

```bash
daas config init          # Write default config atomically (0600 perms)
daas config path --json   # Show resolved config & ledger paths
daas config show --json   # Show merged effective config (redacted)
```

## Global Flags

Supported before or after any subcommand:

- `--json` — Machine-readable JSON output to `stdout`
- `--log-format <text|json>` — `stderr` log format (`text` default via `pino-pretty`, or raw `json`)
- `-v, --verbose` — Enable debug logs on `stderr`
- `-q, --quiet` — Suppress non-error logs on `stderr`
- `--dry-run` — Preview actions without making external mutations
- `--config <path>` — Load a custom config JSON file
- `-V, --version` — Print CLI version

Exit codes: `0` success · `1` runtime error · `2` validation/usage error · `130` `SIGINT`.

## Configuration Precedence

1. CLI flags
2. `DAAS_*` environment variables (see [`.env.example`](./.env.example))
3. Local project config (`.daasrc.json` or `daas.config.json`)
4. User config (`~/.config/daas-cli/config.json` or `$XDG_CONFIG_HOME/daas-cli/config.json`)
5. Built-in defaults

## Development

```bash
git clone https://github.com/daas-llc/daas-cli.git
cd daas-cli
npm install
npm run ci          # biome check + tsc --noEmit + build + vitest
npm link            # link local `daas` binary into PATH
```

Scripts: `npm run check`, `npm run lint`, `npm run format`, `npm run typecheck`, `npm test`, `npm run build`, `npm run ci`.

See [SECURITY.md](./SECURITY.md) for the security model and vulnerability reporting.

## License

MIT — © 2026 DaaS LLC
