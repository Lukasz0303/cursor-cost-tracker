# Security — Cursor Cost Tracker

## Session token

- Source: `ItemTable` in `state.vscdb`, key `cursorAuth/accessToken`.
- Cookie: `WorkosCursorSessionToken={jwt.sub}::{accessToken}`.
- When Cursor encryption at rest is on, that value starts with `cursor-safe-storage:`. On macOS the extension derives the key from the login keychain item `Cursor Safe Storage` / `Cursor Key` (fallback `Chromium Safe Storage` / `Chromium Key`) and decrypts the `v1` ciphertext in the extension host before the JWT check. On Windows the raw AES key is DPAPI-unprotected from `os_crypt.encrypted_key` in Cursor's `Local State` (via PowerShell `ProtectedData.Unprotect`). The keychain password, DPAPI key, plaintext token, and cookie are not logged. A sealed value that does not open is `Could not decrypt Cursor session`, not a sign-in prompt. Linux still reads plaintext tokens only. A database over 1.5 GiB stays on `node:sqlite` and is not copied for sql.js.
- **Forbidden:** `console.log` / output channel with token, cookie, JWT, or `sub`.
- **Forbidden:** `postMessage` with token or raw cookie.
- Webview: serialized rows (time, model, cost, tokens, kind, list price, numbers-only briefs, group labels). Chart day lists are that same loaded sample. No prompt text and no code.
- Codex rows are the same kind of metadata (time, model, tokens, estimate). Rollout prompt text and tool output are not posted. The imported copy lives in extension global storage. The window that holds the import writes that file; another window reloads those bytes and does not save over the file. Delete removes that copy only. Codex files are not uploaded.
- The billed-spend donut posts aggregates only (label, dollars, query count, share) plus the sample’s date range and counts, and the credited Optimize total. It does not add the session cookie, the account email, or prompt text. Grade buckets are a local settings string (`cursorCost.spendMixBuckets`): length-capped `JSON.parse`, then Zod. No `eval`, no network. Invalid JSON keeps the last good list.
- An OpenAI organization admin key, when the user connects Web, stays in Secret Storage. It is not a `cursorCost.*` setting, not in the webview, and not in logs. The source picker does not offer OpenAI API; a stored `openai-api` value is still accepted. The check calls `api.openai.com` and does not store usage buckets. A local JSONL path is a setting; this version does not import that file into the query table.
- AI line totals come from local index keys and composer headers. Composer titles also come from conversation metadata in Cursor's search index, workspace and profile storage, CLI chats, and agent-host history. Message `text` is not read. A grouped row label is that title, `#` plus eight id characters, or the Ungrouped bucket.

## SQLite

- Read-only. Prefer `node:sqlite` on the live file (no full copy). sql.js copy only when the file is small enough to load. Then `SELECT value FROM ItemTable WHERE key = ?`.
- Parameterize / escape the key — never concatenate SQL from user input.

## Webview

- `enableScripts: true`. Command URIs allowlisted to `cursorCost.exportCsv`, `cursorCost.openDashboard`, and `cursorCost.openPricing` (save dialog and external URL need a real click). The same list includes the gated CSV export; that command stays off the public tabs.
- CSP: `default-src 'none'; style-src ${cspSource}; script-src 'nonce-…'`.
- No `enabledApiProposals`.

## Network

- Usage and analytics: `cursor.com` only, with the session cookie, 15 s timeout.
- Cloud conversation titles: `POST https://cursor.com/api/background-composer/list` with the session cookie, no redirects, and a 15 s timeout. The extension stores only conversation IDs, titles, and parent/project relationships in `globalState`, associated with a hash of the account.
- Additional remote titles: `https://api2.cursor.sh/aiserver.v1.DashboardService/ListSharedConversations`, `https://api2.cursor.sh/aiserver.v1.GrokBotService/ListGrokBotAgents`, and `https://api2.cursor.sh/aiserver.v1.GrokBotService/ListGrokBotAgentSessions`, using the session's bearer token, no redirects, and a 15 s timeout. Resolved titles for billed conversations are retained per account in `globalState`.
- OpenAI admin-key check: `api.openai.com` organization usage, only after the user connects. No product telemetry. Codex list prices are a local table. A named model with no exact row takes the closest row from that table. Nothing is fetched to fill the rate.
- Model prices: public Cursor docs markdown. No cookie.
- Support → Write a message: `POST` to FormSubmit with nickname, topic, body, consent, and the account email. The session token is not in that body. The mail app stays closed.
- No product telemetry.

## Audit (command `9-security-token-audit`)

Before a VSIX: grep `src/` and `dist/` for `accessToken`, `WorkosCursorSessionToken`, `Bearer`. Result: zero hits in logs and the webview.
