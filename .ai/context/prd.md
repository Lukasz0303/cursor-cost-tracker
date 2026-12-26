# Cursor Cost Tracker — Product Requirements

**Product:** VS Code / Cursor extension  
**Repo:** `cursor-cost-tracker` (standalone, MIT)  
**Document version:** 2.26  
**Date:** 2026-11-26  
**Status:** Product decision through **1.8.3**  
**Canonical location:** this file (`.ai/context/prd.md`)  
**Polish translation:** [prd.pl.md](./prd.pl.md)

---

## 1. What it is

**Cursor Cost Tracker** is a lightweight extension for **Cursor** (primary target) and **VS Code** (when Cursor is installed beside it). It shows AI usage **inside the editor** so you do not need cursor.com.

Two UI surfaces:

| Surface | Pattern | In the IDE |
|---------|---------|------------|
| Always-on summary | Current, Today | **status bar** (bottom) |
| Details | Last N queries (default 1000) + Close | **webview panel** (editor tab) |

Clicking **Current** or **Today** opens the history panel on **Statistics**. A recent-query chip opens the **queries list**. No intermediate menu and no browser.

---

## 2. Problem

Cursor bills chat, agent, and inline edits in USD and tokens. Official usage lives on the account site or a limited dashboard — not on the IDE status bar while you work.

1. You cannot see current and daily spend while coding.
2. A large agent query (hundreds of thousands or **millions** of tokens) surprises you after the fact.
3. History (time, model, cost, tokens, input/output, kind) requires leaving the IDE.
4. There is no in-editor warning when a single query blows a token spike, and no way to dismiss or inspect that row.

**Non-goals:** Cursor payments, other IDEs, team dashboards, estimating cost *before* a prompt is sent, auto-fixing or rewriting the user’s code, reading chat/agent transcript bodies, or workspace LLM scans. **Allowed (Optimize tab):** ready prompts built only from usage metadata (model, tokens, cost) that the user opens in Cursor Chat.

---

## 3. Vision

> Like a battery indicator, but for the Cursor budget: always at the bottom, one click to full history.

After install (signed-in Cursor), the bar shows Current and Today. Click Current or Today opens Statistics; a recent-query chip opens the Last N table.

---

## 4. Users

| Persona | Priority | Need |
|---------|----------|------|
| Cursor developer (Pro / Business / Team) | P0 | Current, Today, Last N |
| Agent power user | P0 | Quick view of expensive queries |
| VS Code without Cursor | P2 | “Sign in to Cursor”; manual token later |

**MVP platforms:** Windows (P0), macOS and Linux (P0 `state.vscdb` paths).  
**MVP IDE:** Cursor. VS Code only if it finds Cursor’s local session database.

---

## 5. UI decision (binding)

### 5.1 Status bar

Right side (`StatusBarAlignment.Right`).

```
… │  $(credit-card) 3.79 $ / 250.00 $  │  $(calendar) 3.79 $ / 11.19 $  │  ↻  │  0.03 $ - 64.8k  │  0.10 $ - 237.0k  │  ! 1.20 $ - 1.2M  │
```

**Team / company:** Current is the dollar pool (`used $ / limit $`). **Personal Pro / Pro+:** Current follows the forecast focus. **All** is the **average** of included-quota percents vs 100% (`32% / 100%` when Cursor Models and Other Models are 33% and 31%). The starting choice is **Cursor Models**, so Current and Today show that quota until the user picks All or Other. Today is that set’s today % vs even daily pace, with today’s dollar sum in parentheses (`3.5% / 4.5% (17.12 $)`). The status bar stays on Cursor when the history panel is showing Codex. OpenAI API is not a selectable source.

Order is **Current**, **Today**, **Refresh**, then the newest queries. `cursorCost.recentQueryCount` controls how many query chips are shown (**1–10**, default **3**). Current+Today share one chip (priorities far from Ln/Col ~100). Refresh sits after that chip so it stays visible when query chips overflow. Each recent query is its **own** item so only a spike is red — VS Code cannot color part of one item. Each query is `cost - compact tokens`. Prefix `!` when that query has `tokens >= cursorCost.spikeTokenThreshold` (default **1_000_000**) and `cursorCost.showSpikeWarning` is on. Click Current / Today opens Last N on the **Statistics** tab. A recent-query chip opens the **queries list**. Refresh fetches from cursor.com on demand. Export CSV is on the Last N toolbar, not the status bar.

| Item | Text | Tooltip | Click |
|------|------|---------|-------|
| Current | Team: `$(credit-card) 3.79 $ / 250.00 $`. Pro: `$(credit-card) 32% / 100%` (mean of included quotas) | Hover card: plan, included/on-demand meters, reset, top models, Open Dashboard / Refresh | **open Statistics** |
| Today | Team: `$(calendar) 3.79 $ / 11.19 $`. Pro: `$(calendar) 3.5% / 4.5% (17.12 $)` (mean today % / daily pace, today $) | same hover as Current (one chip) | **open Statistics** |
| Refresh | `$(sync)` / `$(sync~spin)` | Refresh usage from cursor.com | refresh only, no panel |
| Last 1–10 queries (default 3) | `0.03 $ - 64.8k` or `! 1.20 $ - 1.2M` | model · time · tokens · kind | **open queries list** |

Colors: when warnings are on, good state uses `cursorCost.okColor` (default green `#89D185` on dark themes, `#18794E` on light). **Team:** at/over monthly or daily dollar cap uses `cursorCost.warnColor` (default red `#F14C4C` on dark, `#C50F1F` on light). Custom hex is used as-is. **Pro / Pro+:** Current (included percents) and Today (query sum, often no daily cap) stay the good color — they are not a dollar-pool overage — **unless Burn Rate Guard** is on and the live window is at warning/critical, in which case **Today** uses warnColor. A `!` spike on a recent query uses warnColor. Loading/error — default. When `cursorCost.showSpikeWarning` is off, there is no `!` and no status color. Warn at, colors, and the warning toggle live on the **Settings** tab.

Empty recent slots are hidden. Spike **Ignore** store (`cursorCost.ignoredSpikes`) exists; table button + bang recompute remain v1.1 follow-up.

### 5.2 Click → history panel

Primary path: **not** Quick Pick. Open the panel immediately. Current / Today land on **Statistics**. A recent-query chip lands on the **queries list**.

**Container:** `WebviewPanel`, reused ID. The title follows the sample (Last N, or the From–To range).

| TIME | MODEL | COST | TOKENS | INPUT / OUTPUT | KIND |
|------|-------|------|--------|----------------|------|
| `1.09.2026, 10:05:12` | default | 0.03 $ | 64,755 | 12,856 / 168 | Included In Business |

Newest first, monospace body, CSS `--vscode-*`. Command Palette: `Cursor Cost: Show Usage History`.

Toolbar: **Last N Cursor queries** (default 1000) | **Statistics** | **Charts** | **Optimize** | **Support** | **Settings**. Queries toolbar: **Over Warn at** (toggle — only queries at/over the token warning), **Optimized**, **Group by conversation** (default off), **Refresh** (fetch from cursor.com), and **Export CSV** (always flat request rows). Show last / From date / To date, and the same group toggle, stay under Settings. Statistics is the glossary for Current/Today, a **Month to date** meter (this month’s spend vs working days so far × daily budget, or vs a working-day pace forecast when there is no daily cap) with a used/forecast chart — on Pro one line pair per included quota on a 0–100% axis, plus a today-vs-daily-budget meter per quota — plus cycle / Last N aggregates. Charts: tokens and cost over time as cumulative bars + line on one scale. Click a bar for that day’s totals and the queries already in the sample. **Sample / Last 7 / Month** zooms that series without another fetch. The same **Monthly cost forecast** control as Statistics (meters, range, used/forecast/ideal), then Today / This month / All time mix cards from that sample. **Optimize:** three colored collapsible depth cards (Quick / Balanced / Deep) with per-card Run + expand-to-preview; Default badge follows `cursorCost.optimizeDepth` (Balanced by default). Toolbar **Run Optimize** and a card’s Run paste that depth into the **open** Agent chat (`composer.focusComposer`). Play on a conversation row opens that conversation (`composer.openComposer` with its id) and pastes a billing brief that tells the agent to use the open chat. Findings focus the last expensive / red query. Projected save shows `0 / 0.00 $` until the agent writes `.ai/optimize-savings.md` (`cct-savings` with `project`, mid tokens/USD, `run`); every prompt requires a closing tokens/USD/project report. One collapsed card is the **projected cost saved on a similar request**; expand for the explanation plus credited per-project totals from `globalState`. Not a whole-workspace audit. No chat transcript is read by the extension. **Support:** Buy Me a Coffee (URL in `src/supportLinks.ts`). GitHub Sponsors tiers stay in code but are hidden until the sponsor URL is set. Settings holds every `cursorCost.*` key, including Warn at, **Group by conversation**, Show last, **From date**, **To date**, forecast window, Show warnings, Optimize depth, and Good/Warning colors. Last N figures are the events API sample — not the Current pool.

**Token spike (v1.1, required after MVP):** extra column or leading `!` when `tokens >=` the user threshold. Row actions:

| Action | Effect |
|--------|--------|
| **Ignore** | Persist fingerprint in `globalState`. Bang hidden on that row and dropped from the status-bar spike set. |

No **auto-repair**, workspace LLM scan, or chat-transcript analysis. Spike Ignore store is landed; UI dismiss + status-bar drop remain v1.1 follow-up. Un-ignore (optional): small “Show ignored” control in the table.

**Critical last-query alert:** when the **newest** query is at or above `cursorCost.criticalTokenThreshold` (default **10,000,000** tokens) **or** `cursorCost.criticalCostUsdThreshold` (default **$5**), the extension host shows a blocking error dialog. Independent of the status-bar `!` (`showSpikeWarning`). Each newest-query fingerprint is processed once (`globalState` `cursorCost.lastCriticalSeenKey`). A historical last query older than five minutes is remembered on first load — no modal — so a restart does not block work. A query that just completed still alerts. **Open History** opens Last N. Toggle: `showCriticalAlert`.

**Burn Rate Guard (1.0.4):** sum billed `costUsd` in a live window ending **now** (default **10 minutes**). Statistics always shows **Current burn rate** when enabled (`3.42 $ / 10 min`, optional `×` vs the user’s own recent pace, Today total). Window spend ≥ **$2** (default) shows a **non-modal** warning toast; ≥ **$5** a **non-modal** error toast. Once per episode, escalate warning→critical once, Snooze 30 min, first-load grace 5 min. Does **not** stop Cursor. Optional **Focus Composer** on the critical toast. `minQueries` default **2** so a single expensive query stays the last-query critical alert. Included Pro events at $0 still show token throughput on the card; dollar toasts may never fire. Today chip uses warnColor when the window is warning/critical and Show warnings is on. Last N rows in the window get warn styling (no 7th column). Toggle: `cursorCost.burnRateGuard`.

**Generated Lines Insight / Coding stats (1.0.4, $ rates in 1.0.6):** for the **active workspace**, Statistics shows a **Coding stats** card in the same sample window as the queries table: **landed / AI = %** (your git insertions on `main`/`master` ÷ AI composer lines for this repo), the same **if this branch landed** (`(landed + this branch) / AI`), and **All on Cursor** (dashboard Lines Edited, split under **Projects** by local composer mix). When that window has both cost and line totals, the card also shows window spend **per 1k landed lines** and **per 1k AI lines**. Charts uses the same formulas. Not `AI − pending`; not line-level blame. Toggle: `cursorCost.codeLinesInsight` (default **true**).

**Model pricing (1.0.5):** Statistics shows the public Cursor price table (`https://cursor.com/docs/models-and-pricing.md`, cached six hours, no session cookie): input / output / cache, Active / Hidden, request counts from the sample, and a CursorBench score. Toolbar **Model pricing** runs `cursorCost.openPricing`.

**Support message (1.0.5):** Support → Write a message sends Comment / New feature / Bug report / Other to the author via FormSubmit. The mail app stays closed. The session token is not in the POST. Buy Me a Coffee stays on the tab. GitHub Sponsors stays hidden until its URL is set.

**Sample window (1.0.6):** `historySample` is the one resolver for the queries table, Statistics sample, Charts daily bars, Coding stats, and CSV. Last N **or** a From–To calendar range (cap 10,000). `cursorCost.historyToDate` empty means through today. It does not change Current, Today, Burn Rate Guard, or the critical alert. From and To do set the monthly forecast axis: the chart snaps out to whole months or the whole billing cycle. On a dollar plan they do not replace the cycle pool with the sum of the loaded requests.

**Play on a red query (1.0.6, retargeted in 1.0.7):** a red TOKENS cell has Play. Since 1.0.7 the host opens that conversation (`composer.openComposer` with its id) and pastes a numbers-only brief for that conversation into the open chat; it does not press Start. No conversation id → the brief is that one query. Grouping uses the usage-event id only (no time-gap guess). The extension does not read prompt text or code. Rows touched by Play or Run Optimize are stored in `globalState` `cursorCost.optimizedTargets`. The queries toolbar **Optimized** filter shows those rows.

**Source (1.0.8):** the history panel offers **Cursor** and **Codex local** (`cursorCost.querySource`, default `cursor`). OpenAI API is not in that list. A stored `openai-api` value is still accepted until the user switches to Cursor or Codex. Current, Today, and a recent-query chip open the panel on Cursor and write the source back to `cursor`. The status bar does not show Codex.

**Codex local (1.0.8):** sessions are read from Codex home on this computer (`cursorCost.codexHome`, default `~/.codex`; empty uses `CODEX_HOME` when that directory exists). Import is on by default (`cursorCost.codexImportEnabled`). Files are not uploaded and Codex login is not opened. A Remote SSH window reads this computer, not the SSH host. Queries, Statistics, and Charts use the same From–To sample as Cursor. Columns: time, model, context, cost, tokens, input, cached, output, reasoning. Group by thread (`cursorCost.codexGroupByConversation`, default **true**) is separate from the Cursor switch. Context is the newest request’s input share of the 1.05 million token window: up under 60%, red at 60% or more. A token `!` uses the same Warn at threshold. Dollars are an OpenAI standard-list estimate (long-context rate above 272k input). A named model with no exact row takes the closest list rate, so the cost and the rate fields are not blank. `gpt-6.1-terra` and `codex-auto-review` are on that list. A request with no model stays unpriced. A rate saved in Settings replaces the list. Refresh reprices rows that had no estimate. The table total shows the estimate. It is not an invoice. Statistics can open the current standard price list under the models in the sample; each column sorts, and it stays open when Statistics refreshes. Rate-limit snapshots written in camelCase are read. An empty snapshot does not replace the last real window from the same limit ID. Current shows only observations no older than 30 minutes whose reset is still ahead; older readings retain their observation time and are marked out of date. Limit samples are local observations, not live account reads, and their account and workspace are not verified. The Codex pool and legacy samples with no limit ID are kept separate from other pools and from each other. Forecasts require a fresh observation. A refresh started while a scan is running waits for that scan. The window that holds the import writes the local database; another window reloads that file and does not save over it. Statistics titles these windows as a limit window, not a billing cycle. A missing timestamp is not kept as 1970, and titles come from the session index. Export CSV stays flat. Daily token and cost charts include empty days. The limit chart is that window in percent, from the From date through the local day of that window’s reset (a 7-day window is 10080 minutes and ends at its reset, not on today), with a 100% ceiling. Bars are green inside the even plan and red above it. The dashed line is the pace through the reset, including when no pace number was supplied. The next day is not drawn. With From set, the Cursor monthly forecast still continues through the last day of the current period (calendar month, or the billing-cycle end). The coding-stats lines chart stays on Cursor. Play and Run paste a billing brief into the open Agent chat and do not submit it. **Optimized** matches a saved analysis only. The extension does not read the prompt. Rescan re-reads the files. Delete is two steps and removes only the imported copy.

**OpenAI API (1.0.8):** not offered in the source list. The connect path stays in the code. Web can check an organization admin key and keep it in Secret Storage. Local file can store a JSONL path (`cursorCost.openaiSinkPath`, mode `cursorCost.openaiConnectMode`). This version does not list those calls in the query table.

**Quota and forecast focus (1.0.8):** Statistics shows a quota card (included Auto and API share on Pro, used and remaining, on-demand on or off, personal spend cap) and accepted lines for today and the selected period. Dollar plans use the dollar pool on that card. The monthly forecast can follow All, Cursor Models, or Other Models. Current and Today follow that choice. The starting choice is Cursor Models.

**Billed spend (1.0.8):** Statistics shows one donut of billed `costUsd` for the loaded sample (Cursor or Codex; the same Last N or From–To window). Chips switch the slice in the panel and do not refetch: Model, Vendor, Size, Limit, Kind, Conversations, Grade, Cache. Each slice shows dollars, the number of billed queries, and the share. Slices under 1% fold into Other, except Kind and Limit, which keep their labels, and Conversations, which keep the six largest. A `$0` row does not grow a dollar slice (Kind and Limit still count the row). A sample with no billed dollars says so and does not switch the donut to tokens. Size bands are under 20k, 20–100k, 100–500k, 500k–1M, and 1M or more. Cache is the largest token bucket on that request (cache read, then cache write, then output, then input). Vendor uses the account catalog, then a local family name (Anthropic, OpenAI, xAI, Google, Cursor), then Unknown. Grade is the first matching bucket: a case-insensitive substring of the model id, not a regular expression. Unmatched models are Other. Settings → Spend mix (`cursorCost.spendMixBuckets`) holds that JSON. Empty uses Cheap / Balanced / High. Invalid JSON keeps the last good list (at most 8 buckets, 4 KB). Limit is Optimized first, then a query at or over Warn at (Over limit), then Good. On the Limit chip, Saved with Optimize shows the credited lifetime total in dollars and tokens. The footer is the sample’s date range, query count, billed count, and conversation count. The payload is those aggregates. It does not include the prompt, the session cookie, or the account email.

**List price (1.0.6):** expanding a query row shows catalog input / output / cache-write / cache-read dollars beside billed cost. That is the price table, not the invoice. The Statistics sample also shows about how much cache-read saved versus input list price.

**Group by conversation (1.0.6):** `cursorCost.groupQueriesByConversation` defaults to **false**. The queries toolbar switch and Settings → Recent queries stay in sync. On: one collapsed row per local chat title (request count and totals); expand for the same six columns. Chats that share a title merge (trim, collapsed whitespace, case-insensitive). An id with no title is labelled `#` plus the first 8 characters. Cursor CLI threads with no chat title fold into one row per local hour when grouping is on. `cursorCost.showCliThreads` (default **true**) hides them when off. Requests with no conversation id land in **Ungrouped** and do not get a Play brief. **Over Warn at**, the spike `!`, and Play still apply. Play on a merged-title row uses the conversation id that owns the dearest request. Export CSV stays flat. Titles come from the local index, local Project metadata, Cursor's cloud agent list, additional local history stores, usage event metadata, shared conversations, and Grok Bot metadata. Previously resolved titles are retained per account; a Project name and short conversation ID are the last fallback. Project coordinators and their workers appear as separate rows prefixed with the Project name and retain their billing category. The extension does not invent groups from time gaps and does not read prompt text. Statistics, Charts, and Optimize are not grouped.

**Site:** product page at `https://cursorcosttracker.com/` (`site/`, GitHub Pages). `package.json` `homepage` is that URL.

### 5.3 Out of MVP

Quick Pick as default click, Activity Bar, blocking modal on the history click path, 6-column TreeView, React/Vue in the webview, a separate Electron app, auto-repair / workspace scan / reading chat transcript bodies (structured composer header line totals and checkpoint hunk counts for Generated Lines are allowed; message `text` is not).

---

## 6. MVP goals

| ID | Goal | Criterion |
|----|------|-----------|
| G1 | Costs in the IDE | status bar within 10 s of startup (signed-in user) |
| G2 | One click to history | Statistics (Current/Today) or Last N table (query chip) &lt; 2 s (cache) |
| G3 | Consistent numbers | Current/Today match Cursor usage (± $0.01) |
| G4 | Zero configuration | VSIX, no `.env` |
| G5 | Does not block work | no modals on the normal path; API error = N/A. Blocking dialog only for a last-query critical alert (default 10M tokens or $5). Burn Rate Guard uses non-modal toasts only |

---

## 7. User stories (MVP)

| ID | As a… | I want… | so that… |
|----|-------|---------|----------|
| A1 | developer | to see Current on the bar | I know cycle spend |
| A2 | developer | to see Today on the bar | I can pace the daily budget |
| A3 | developer | to click Current or Today | I see Statistics (monthly forecast) |
| A4 | developer | a warning color | I notice overspend |
| A5 | developer | Refresh | I sync after a long agent run |
| A6 | developer | a clear error without a token | I know I must sign in |
| A7 | developer | a tooltip with plan and cycle date | I get context without the table |

v1.1 leftovers still open: table **Ignore**, 80%/90% spend alerts, Copy stats. The `!` and the threshold setting shipped earlier.  
**1.0.2–1.8.3** (what the tree does now) is §5.2 and the history table in [codebase-snapshot.md](./codebase-snapshot.md): forecast, critical alert, Optimize, Burn Rate Guard, Coding stats, **11 UI languages** (Ukrainian added after 1.0.4), model pricing, billing-cycle forecast, Play, list price, To date, group by conversation, chart day detail, Codex local history, quota card, forecast focus, and the billed-spend donut.

### 7b. User stories (v1.1 — token spike)

| ID | As a… | I want… | so that… |
|----|-------|---------|----------|
| B1 | developer | a `!` on the status bar when a query exceeds my token limit | I notice a spike without opening the table |
| B2 | developer | the same `!` on that row in Last 100 | I see which query exploded |
| B3 | developer | to set the limit (default 1,000,000 tokens) | 1M is not hardcoded for everyone |
| B4 | developer | **Ignore** on that row | the bang goes away if I accept the cost |
| B5 | developer | ignored spikes to stay dismissed after reload | I am not nagged again |
| B6 | developer | a blocking alert when the last query hits 10M tokens or $5 | I cannot miss an extreme request |

---

## 8. Data

**Session:** `cursorAuth/accessToken` from SQLite `state.vscdb` → cookie `WorkosCursorSessionToken={sub}::{token}`.

| OS | Path |
|----|------|
| Windows | `%APPDATA%\Cursor\User\globalStorage\state.vscdb` |
| macOS | `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` |
| Linux | `~/.config/Cursor/User/globalStorage/state.vscdb` |

**Current:** `GET https://cursor.com/api/usage-summary`. Team / company: dollar pool (individual onDemand → plan → team onDemand → overall). Drop any pool whose limit is above **1,000,000 cents** ($10,000) — that is the org `pooled` / leftover on-demand cap (e.g. $24,800), not the personal $250 seat. Same filter as Stack Manager `isPersonalMonthlyPool`. Never read `teamUsage.pooled`. Personal Pro: dashboard bars `autoPercentUsed` (Cursor Models) and `apiPercentUsed` (Other Models) — not `plan.used/limit`. Unlimited → hide Today.

**Today:** `POST …/dashboard/get-filtered-usage-events` — `dailyBudget = remaining / days left` where days follow `cursorCost.budgetDayBasis` (`workingDays` = Mon–Fri left, default; `calendarDays` = every remaining calendar day); `todayUsed` = sum of today’s cents (local timezone).

**Month to date / Monthly cost forecast:** same events sample. **Unit follows the plan:** Team / Business / Enterprise use **dollars** (`unit: 'usd'`); personal Pro / Pro+ use **included percent** (`unit: 'percent'`). Team: this calendar month’s spend / (pace days so far × daily budget), one Spend series with run-out / today vs daily budget meters. Personal Pro: included quotas vs even pace (100% ÷ pace days this month). Pace days follow `budgetDayBasis`: Mon–Fri by default, or all calendar days. The same forecast chart appears on Statistics and Charts (calendar days 1st → month end: cumulative bars + used on one scale, dashed forecast, dotted leftover ideal). No daily dollar budget on Team: spend / pace-day dollar forecast. No pace day yet → spend / — without a meter. On a dollar plan the used amount is the usage-summary cycle pool when that pool is higher than the loaded requests. Daily bars stay those requests. The rest of the pool is in the cumulative total from the start of the cycle, and the forecast names the loaded total, the pool, and the gap. A pace that reaches the limit on the last working day names that day. A line that only meets the ceiling because it was drawn up to the limit still lasts the period. Dollar axis labels use a wider left inset so the amounts stay visible. Percent charts keep the previous inset.

**Forecast window:** `cursorCost.forecastWindow` defaults to `calendarMonth` and may use `billingCycle` for the Monthly cost forecast only. Billing Cycle is available when `usage-summary` provides a valid monthly `[start, end)` window (26–35 days); otherwise the option is hidden and the effective window falls back to the calendar month. In calendar-month mode, an in-month renewal marks the chart and drops used/forecast at the renewal day. Status bar and Today remain calendar-month based. When From or To is set, the axis snaps outward to whole calendar months, or to the whole billing cycle. A To date in the middle of a cycle does not clip that cycle. 12 Sep–15 Nov draws 1 Sep through 30 Nov. Each month on that axis is its own cycle and the cumulative restarts at zero. The cycle end day is included even when the end timestamp is local midnight. The mark at the end of the range is a vertical line, the same kind the Codex chart uses at a window reset, instead of the forecast sloping down to zero.

On Pro the block is titled **Monthly cost forecast**. Each quota meter shows cycle used vs 100% plus a run-out date (or “lasts the month”), and the 0–100% chart marks where each forecast hits the ceiling. Quota percent is only reported per cycle, so a day’s share is weighted by that day’s dollar spend.

**Sample (`historySample`):** same events API, `pageSize=100`. Default is Last N: `cursorCost.historyLimit` (default **1000**, min 100, max 10_000). When `cursorCost.historyFromDate` is a local calendar day (`YYYY-MM-DD`), fetch that day’s 00:00 through `cursorCost.historyToDate` or the end of today when To is empty (still capped at 10,000). One resolver feeds the table, Statistics sample, Charts daily bars, Coding stats, and CSV.

**Timezone policy:** All calendar days in the product (Today, From–To, Charts daily bars, Coding stats day keys, MTD buckets) use the **IDE’s local timezone**. Internal timestamps stay epoch milliseconds. The Last N TIME column and Optimize conversation briefs show local wall-clock time; Optimize adds a short zone label (e.g. `CEST`). Canonical helpers live in `src/time/`.

**Spike fingerprint (v1.1):** stable id from the API if present, else `${timestamp}|${tokens}|${costUsd}|${model}`. Ignored ids in `context.globalState` key `cursorCost.ignoredSpikes`.

**Refresh:** `activate` must not block the UI; poll every 1 minute (1–60); manual Refresh; `AbortController`.

**Security:** token only in the extension host; webview gets events only; never log the token; no telemetry in MVP.

---

## 9. Technology

VS Code Extension API. TypeScript + esbuild + StatusBarItem + vanilla webview + `fetch` + sql.js + Vitest + vsce.

Details: [tech-stack.md](./tech-stack.md).

File map: [architecture.md](./architecture.md). What each version added: [codebase-snapshot.md](./codebase-snapshot.md).

---

## 10. Commands and settings

| Command ID | Title | Since |
|------------|--------|-------|
| `cursorCost.showHistory` | Show Usage History | 1.0.0 |
| `cursorCost.refresh` | Refresh | 1.0.0 |
| `cursorCost.openDashboard` | Open Dashboard | 1.0.0 |
| `cursorCost.exportCsv` | Export recent queries CSV | 1.0.0 |
| `cursorCost.openPricing` | Open model pricing | 1.0.5 |

| Key | Default | Notes |
|-----|---------|--------|
| `cursorCost.pollIntervalMinutes` | 1 | 1–60; Settings **Auto-refresh** |
| `cursorCost.showStatusBar` | true | Settings status-bar editor |
| `cursorCost.showToday` | true | Settings status-bar editor |
| `cursorCost.minimalMode` | false | Current + Refresh only; Settings status-bar editor |
| `cursorCost.recentQueryCount` | 3 | 1–10 newest queries on the status bar |
| `cursorCost.spikeTokenThreshold` | 1000000 | min 1000; Settings tab edits in **k** (100 = 100k tokens); `!` on that query |
| `cursorCost.showSpikeWarning` | true | off = no `!` and no green/red |
| `cursorCost.showCriticalAlert` | true | blocking dialog when the newest query hits the critical token or dollar threshold |
| `cursorCost.criticalTokenThreshold` | 10000000 | min 1000; Settings tab in **k** (10000 = 10M); either threshold is enough |
| `cursorCost.criticalCostUsdThreshold` | 5 | min 0.01 USD; either threshold is enough |
| `cursorCost.burnRateGuard` | true | live window on Statistics; non-modal toasts; Today tint when high |
| `cursorCost.burnRateWindowMinutes` | 10 | 2–60; right edge is now |
| `cursorCost.burnRateWarningUsd` | 2 | min 0.01; non-modal warning toast |
| `cursorCost.burnRateCriticalUsd` | 5 | never below warning; non-modal error toast; does not stop Cursor |
| `cursorCost.burnRateMinQueries` | 2 | 1–50; a single query stays the last-query critical alert |
| `cursorCost.burnRateWarningToast` | true | off = remember episode without a toast |
| `cursorCost.burnRateCriticalToast` | true | off = remember episode without a toast |
| `cursorCost.codeLinesInsight` | true | Coding stats on Statistics and Charts (landed / AI · All on Cursor) |
| `cursorCost.groupQueriesByConversation` | false | Fold the queries list into one collapsible row per local chat title. Shared titles merge. CLI threads with no title fold into one row per hour. No id → **Ungrouped**. Export CSV stays flat |
| `cursorCost.showCliThreads` | true | Show Cursor CLI threads on the queries list. Off hides them |
| `cursorCost.codexImportEnabled` | true | Read local Codex rollout files on this computer. Does not upload them |
| `cursorCost.codexHome` | `~/.codex` | Codex parent directory (the folder that contains `sessions/`). Empty uses `CODEX_HOME` when that directory exists |
| `cursorCost.codexGroupByConversation` | true | Fold Codex requests into one row per thread. Separate from the Cursor group switch |
| `cursorCost.querySource` | `cursor` | `cursor` or `codex-local`. OpenAI API is not in the enum. A stored `openai-api` value is still accepted. Current, Today, and a recent chip write this back to `cursor` |
| `cursorCost.openaiConnectMode` | `web` | `web` (organization admin key in Secret Storage) or `local` (JSONL path). Neither fills the query table in 1.8.3 |
| `cursorCost.openaiSinkPath` | (empty) | Absolute JSONL path when connect mode is `local` |
| `cursorCost.language` | `en` | 11 locales: en, pl, zh-cn, fr, de, ja, ko, pt-br, ru, es, uk. Independent of the VS Code / Cursor display language |
| `cursorCost.historyLimit` | 1000 | min 100, max 10_000; Settings **Show last**; ignored when From date is set |
| `cursorCost.historyFromDate` | (empty) | local `YYYY-MM-DD`; Settings **From date**; empty = Last N |
| `cursorCost.historyToDate` | (empty) | local `YYYY-MM-DD` end of that sample; empty = through today; requires From date |
| `cursorCost.budgetDayBasis` | `workingDays` | `workingDays` (Mon–Fri, default) or `calendarDays` (every day in the month); Settings **Pace by** — Today daily budget, MTD meters, forecast |
| `cursorCost.forecastWindow` | `calendarMonth` | `calendarMonth` or `billingCycle`; Billing Cycle is offered only for a valid monthly usage-summary cycle and applies to the Monthly cost forecast |
| `cursorCost.spendMixBuckets` | (empty) | JSON grade buckets for the Statistics billed-spend donut. Empty uses Cheap / Balanced / High. Invalid JSON keeps the last good list. Match strings are substrings of the model id, not regular expressions |
| `cursorCost.optimizeDepth` | `balanced` | Optimize prompt: Quick / Balanced / Deep |
| `cursorCost.okColor` | `#89D185` | good-state color (darker `#18794E` on light themes) |
| `cursorCost.warnColor` | `#F14C4C` | warning color (darker `#C50F1F` on light themes) |

Activation: `onStartupFinished`.

---

## 11. Phases

| Phase | Scope |
|-------|--------|
| **1.0.0** | session + API, status bar, Last N, Statistics, Charts, CSV, Settings, polling |
| **1.0.1** | Statistics extras; enterprise Current stays on the personal monthly pool |
| **1.0.2** | Monthly cost forecast; critical alert; recent queries 1–10; refresh default 1 min |
| **1.0.3** | Optimize; Support Buy Me a Coffee; budget day basis; From date; Pro % on the bar |
| **1.0.4** | Burn Rate Guard; Coding stats; UI languages (10 at release) |
| **1.0.5** | Model pricing; Support message; landing page under `site/` |
| **after 1.0.5** | Ukrainian (11th locale); billing-cycle forecast window |
| **1.0.6** | cursorcosttracker.com; Play and Run Optimize into a new Agent chat; list price; cache $ saved; $ / 1k lines; To date; `historySample`; Optimized filter; group by conversation (default off); chart day detail and Sample / Last 7 / Month zoom |
| **1.0.7** | Run Optimize pastes into the open Agent chat; Play opens that conversation and pastes the billing brief there |
| **1.0.8** | Codex local history on the same From–To window, with limit charts drawn through the window reset; OpenAI API stays in the code and is not a selectable source; Statistics quota card; forecast focus drives Current and Today; monthly forecast draws through the period end; CLI threads fold by hour; billed-spend donut on Statistics |
| **1.8.1** | Mac keychain decrypt for a `cursor-safe-storage:` token. A database over 1.5 GiB stays on the native SQLite reader |
| **1.8.2** | Windows DPAPI decrypt. Codex camelCase limits, real conversation times and titles, limit-chart pace versus leftover, whole-cycle Cursor forecast with a vertical range-end mark, closest list-price estimate, sortable Codex price list |
| **1.8.3** | Dollar forecast uses the cycle pool when loaded requests are only part of it, and a real last-day run-out keeps its date. Codex observations older than 30 minutes are out of date, limit pools stay separate, a second window reloads the local import, and a refresh during a scan waits for that scan |
| **Still open** | table Ignore + bang recompute; 80/90% spend alerts; Copy stats; Today pace arrows; model-cost simulator; manual Cursor token in Secret Storage; importing an OpenAI JSONL or admin usage into the query table |

---

## 12. Risks

Unofficial API / `state.vscdb` → isolate in `src/usage/`, show N/A. Session: `node:sqlite` read-only when available (multi-GB DBs); sql.js copy only for small files. Remote SSH: `extensionKind: ui`. Rate limit: poll ≥ 1 minute.

---

## 13. MVP acceptance

- [ ] VSIX in Cursor (Windows): Current within 10 s for a signed-in account
- [ ] Today hidden when events fail; Current still shown
- [ ] Click Current/Today → Statistics tab; a recent-query chip → Last N columns from §5.2
- [ ] Close / X dismisses; another click reuses the panel
- [ ] Refresh updates the bar and the table
- [ ] Missing token → message, no crash
- [ ] Token never in the webview or logs
- [ ] Restart Cursor: activate without errors

### 13b. v1.1 acceptance (after MVP)

- [ ] Query with `tokens >=` setting shows `!` on the row and on the status bar
- [ ] Default threshold is 1,000,000; changing the setting updates without reinstall
- [ ] **Ignore** hides that row’s bang and the bar bang if no other spikes remain
- [ ] Ignore survives window reload
- [ ] Queries below the threshold never show `!`

### 13c. Critical last-query alert

- [ ] Newest query at ≥ 10M tokens or ≥ $5 shows a blocking dialog (defaults)
- [ ] The same query is not shown again after dismiss / reload
- [ ] A later newest query over the threshold alerts again
- [ ] First load of a last query older than five minutes does not block
- [ ] Off via `showCriticalAlert`; independent of `showSpikeWarning`

### 13d. Burn Rate Guard (1.0.4)

- [ ] Statistics **Current burn rate** card when enabled, even under the warning floor
- [ ] Window ≥ $2 warning / ≥ $5 critical: non-modal toasts, once per episode, Snooze 30 min
- [ ] First load with newest-in-window older than five minutes does not toast
- [ ] Today chip warnColor when the window is high and Show warnings is on
- [ ] A single expensive query (minQueries default 2) does not fire this toast
- [ ] No second blocking modal; G5 still has only the last-query critical dialog

---

## 14. Open

Panel copy ships in 11 locales; English is the default. Open VSX is how Cursor users install. Homepage is `https://cursorcosttracker.com/`. Still open: table Ignore, 80/90% spend alerts, Copy stats, Today pace arrows, model-cost simulator, a manual Cursor token in Secret Storage, and filling the query table from OpenAI API.

---

## 15. Summary

Cursor/VS Code extension, tree version **1.8.3**. Bar: Current + Today + sync + 1–10 queries + **spike `!`**. Pro Current/Today follow the forecast focus (start: Cursor Models). Click Current/Today: Statistics on Cursor; query chip: queries list on Cursor. The history panel can switch to local Codex (same From–To window; dollars are an API estimate; a limit observation older than 30 minutes is out of date and is not forecast; the limit chart runs through that window’s reset). A dollar forecast uses the cycle pool when the loaded requests are only part of it. OpenAI API stays in the code and is not a selectable source; it does not fill the table. Play on a red Cursor row pastes a numbers-only brief. The queries list can fold into one row per local chat title (default off). Spike Ignore store exists; the table button does not. Optimize is metadata only (no transcript). Statistics includes a billed-spend donut for the loaded sample (`src/spendMix/`). Stack: TypeScript, esbuild, sql.js, Vitest, GitHub Actions. Usage logic in `src/usage/`. Codex logic in `src/openaiHistory/`.
