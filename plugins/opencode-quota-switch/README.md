# OpenCode Quota Switch 0.8.0

A subscription-aware budget manager for OpenCode v2. Each configured agent keeps
its native primary model and effort, a fallback, and optionally an unmetered
last resort. Claude personal session quotas and corporate monthly spend quotas
are detected automatically; Codex uses its reported rate-limit windows. No
subscription-type setting, fixed dollar budget, API token extraction, or
per-day consumption ledger is required for the automatic policy.

## Upgrade / install

**Upgrading from 0.7.0:** replace the existing plugin files and restart OpenCode
once to load the new command. No configuration migration is needed for forced
routing; keep your current provider, agent and budget configuration. The
following setup steps are for fresh installs or older versions.

1. Keep a backup of your old plugin directory and OpenCode configuration.
   Extract this archive into the plugin directory (typically
   `~/.config/opencode/plugins/`). Ensure the entrypoint is
   `~/.config/opencode/plugins/opencode-quota-switch/index.js`.
2. **Merge the budgets from [examples/opencode.json](examples/opencode.json)**
   into your existing plugin options. Preserve your existing agents, prompts,
   permissions, provider configuration, model IDs/efforts, fallback choices and
   any additional plugins. The package path is
   `./plugins/opencode-quota-switch`. The shipped example preserves the eight
   Shogi agent routes.
3. On the OpenCode server, authenticate the Claude and Codex CLIs to the same
   accounts/workspaces used by the OpenCode providers. Use CLI subscription
   login (not API-key billing); this plugin never changes the login or the
   provider's billing settings. Validate identities and readings before use.
4. Restart the service, reopen the terminal or Desktop, and run
   `/quota-refresh` then `/quota-status`.

```sh
node ~/.config/opencode/plugins/opencode-quota-switch/quota-status.js --both
opencode service restart
opencode plugin list
```

OpenCode v2 must expose the `experimental.model.resolve` session hook and server
command transforms; the existing 0.6 transport/UI contract is retained.

### Minimal configuration

These are the relevant options inside your existing `plugins[].options`:

```json
{
  "budgets": {
    "claude-agent": {
      "meter": "claude",
      "switchAt": 85,
      "workingDays": [1, 2, 3, 4, 5],
      "modelScopes": {"opus": "Opus", "sonnet": "Sonnet"}
    },
    "openai": {
      "meter": "codex",
      "switchAt": 85,
      "workingDays": [1, 2, 3, 4, 5]
    }
  }
}
```

The example supplies the existing eight agent primary/fallback routes and the
last-resort setting. The defaults for `switchAt` and `workingDays` are already
85 and Monday–Friday, so the minimum budget is just `{"meter":"claude"}` or
`{"meter":"codex"}`.

No `subscriptionType` field is needed. A valid Claude rolling-window report
takes precedence over optional usage credits; when the account reports only
monthly spend, the same policy automatically operates on its monthly balance.
A personal plan with missing time-window data is not reclassified as
spend-only just because it has optional paid credits.

### Optional overrides

```json
{
  "meter": "claude",
  "switchAt": 85,
  "workingDays": [1, 2, 3, 4, 5],
  "windows": {
    "fiveHour": {"switchAt": 95},
    "weekly": {"switchAt": 90},
    "monthly": {"switchAt": 85},
    "daily": {"switchAt": "auto"}
  },
  "modelScopes": {"opus": "Opus", "sonnet": "Sonnet"}
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `switchAt` | 85 | Permanent percentage cutoff for each applicable provider window |
| `workingDays` | [1,2,3,4,5] | ISO weekday numbers, Monday=1, Sunday=7 |
| `windows.fiveHour.switchAt` | common cutoff | Independent rolling 5-hour cutoff |
| `windows.weekly.switchAt` | common cutoff | Weekly permanent cutoff |
| `windows.monthly.switchAt` | common cutoff | Monthly permanent cutoff |
| `windows.daily.switchAt` | "auto" | Automatically divide long-window cutoff by its eligible day slots; numeric fixed percentage points also supported |
| `windows.daily.workingDays` | common workingDays | Per-daily-policy calendar override |
| `windows.daily.rollover` | true | Rollover is intrinsic to automatic pacing; omit or set true |
| `windows.daily: null` | enabled | Disable daily pacing, keep the permanent cutoffs |
| `windows.<window>: null` | enabled when reported | Disable that individual cutoff (daily pacing requires a long window) |
| `modelScopes` | no mappings | Map Claude model IDs to reported model-family quota windows when session mode applies |
| `modelBuckets` | no mappings | Map Codex model IDs to explicit reported bucket IDs |
| `legacySession` | false | Explicit compatibility mode for the former independent counters and holds |

All percentage inputs are percentage points of the total relevant provider
allowance, not of its remaining balance. Monetary output is rounded for display;
the actual cutoff calculation uses provider amounts and percentage precision.

### Calendar accrual and rollover

Let C be the permanent cutoff, N the number of eligible calendar days elapsed
(including today if eligible), D the daily allocation, R today's temporary
resize and U the cumulative provider usage. The effective allowance is:

```text
D = C / number of eligible days in the provider period  (auto)
nominal = min(C, D * N)
effective = min(C, max(0, nominal + R))
available = max(0, effective - U)
```

Any applicable window at or above its cutoff blocks new requests. A monthly
USD 240 allowance at 85% has a USD 204 cutoff (USD 36 reserve). December 2026 has
23 weekdays: the allocation is approximately 3.696% or USD 8.87 per eligible
day, automatically adjusted in other months or if the provider raises the
subscription cap. The exact monthly cutoff remains 85%; displayed cents are
rounded, not a series of independently charged daily dollar caps.

Unused accrued allowance remains available until the provider period resets.
Weekends accrue nothing with the default calendar, but can spend unused
allowance. There is no separate balance to carry forward or restore after a
restart, and the engine never accrues more than the permanent cutoff.
A fixed 5% daily allocation may reach the 85% cutoff before the month ends.
Five-hour quotas are independent and cannot be translated into daily/weekly
percentages.

All calendar boundaries are UTC. A seven-day rolling cycle is inferred from
its reported reset minus seven days. It has seven UTC day slots, with the
first partial day accruing the full allocation and the last partial day
receiving no additional allocation before the next reset. An explicitly
zero, idle weekly window with no reset has one initial day's allowance; a
nonzero undated window is unavailable for pacing. Monthly spend uses the
provider reset when supplied, otherwise the next UTC calendar-month boundary
(the assumed Enterprise monthly billing schedule). A period with unknown or
inconsistent evidence cannot authorize a dispatch.

Daily allowance is paced from the *whole account's cumulative provider
usage*, including usage by other clients to the extent reflected in provider
telemetry. Today's exact consumption and the exact opening carryover cannot
be reconstructed from a cumulative reading alone. Status therefore shows
the accrued-before-today allocation, a lower bound on earlier unused accrual,
the current cumulative usage and the exact currently available allowance per
the reading, not fabricated day-by-day amounts.

### Commands

| Command | Behavior |
| --- | --- |
| `/quota-status` | Read-only report: detected subscription, account verification, observed usage, cutoff, allocation, accrued total, rollover information, resize and expiry, reset dates, routing and reasons for blockers |
| `/quota-refresh` | Force readings beyond the cache; recompute account, windows, eligibility and quota-classified cooldowns; reconcile the invoking session |
| `/quota-switch provider/model[#variant]` | Force this enabled model for every primary agent and subagent in the location, bypassing quota limits and automatic fallback |
| `/quota-switch list` | List enabled model references in the OpenCode catalog |
| `/quota-pause` | Leave forced mode if active, restore previous selections, and suspend quota routing and metering |
| `/quota-resume` | Restore enforcement, force a fresh reading and reconcile the invoking session |
| `/quota-resize` | List active account adjustments and current available allowance |
| `/quota-resize openai -10%` | Reduce today's accrued allowance by ten percentage points |
| `/quota-resize claude-agent +5%` | Add five percentage points to today's accrued allowance |
| `/quota-resize openai reset` | Clear the active OpenAI account's adjustment |
| `/quota-resize reset` | Clear all configured automatic-provider adjustments, including inactive accounts when storage scan is supported |

Resize accepts signed decimal percentages up to 100 points, accumulates
multiple changes, persists the current adjustment across restarts, shares it
among all agents using the same account/provider/subscription type, and
expires it at midnight UTC. It affects pacing for the account and applicable
model-scope/bucket daily policies, never the permanent weekly/monthly or
5-hour cutoff. Resizing cannot reduce effective allowance below 0 or increase
it beyond the permanent cutoff. Real usage is not refunded. If you borrow
ahead of normal accrual, subsequent days have less available until accrual
catches up.

Resize returns before/after available amounts, before/after adjustment,
expiry, permanent cutoff status and the resulting managed model selection.
It does not launch a model request. Resizing while paused is refused.
Other sessions re-evaluate at their next hook or passive recheck. Commands
do not modify opencode.json or provider billing settings. Paused refresh
only observes; status while paused performs no meter reads or writes.

`/quota-status` uses the existing shared rich rows contract in the terminal
and Desktop, with text fallback. Monetary windows show USD used/limit,
percentage, USD cutoff and margin; daily allowance shows percentage and USD
for each row. Unknown readings are explicitly distinguished from zero.

### Forced routing (0.8.0)

There are three modes, persisted per OpenCode location across restarts:

- **Automatic**: normal per-agent quota/fallback/recovery policy.
- **Paused**: native OpenCode model selection; the plugin does not enforce quotas.
- **Forced**: use one explicitly selected provider/model/variant for all primary
  agent requests, including nested and unmanaged subagents. Quota enforcement,
  automatic fallback and passive recovery do not run in this mode. Provider
  limits, availability and billing continue to apply.

For example, if the model exists in your own OpenCode catalog:

```text
/quota-switch openai/gpt-6.2-sol#medium
/quota-status
/quota-switch claude-agent/claude-sonnet-5-5
/quota-resume
```

The command validates the enabled catalog entry (and named variant when the
catalog advertises variants) before switching. Without `#variant`, the model's
native default effort applies. `/quota-switch list` lists model IDs in a notice;
the native `/models` picker is useful for browsing a large catalog. Invalid
references leave the mode unchanged. The command changes selection only; it
never creates or resumes a model request. The invoking session is switched
immediately; other sessions switch at their next prompt, tool boundary or
primary model resolution. It does not rewrite agent definitions, permissions,
prompts, tool configuration, `opencode.json` or provider credentials. The
scope is the entire location, not only the current chat or its child tree.

Each affected session has a persistent undo journal preserving the previous
model and variant across repeated force switches and server restarts. On
`/quota-pause`, the previous selections are restored without quota enforcement;
`/quota-resume` restores them and re-evaluates the invoking session's original
routing policy. Other affected sessions are restored from storage when scanning
is available, or lazily at their next admission. Automatic routing then
re-evaluates them on their normal hooks. A child created already on an inherited
forced selection uses the parent's recorded original selection, or its own
configured model, as the restoration baseline. OpenCode does not distinguish
an explicit child override identical to the inherited model in session state;
that ambiguous case is treated as inherited. Unrelated manual selections made
before leaving forced mode are respected if the plugin has not reasserted the
override. Existing pause-state records remain compatible.

The dispatch hook can substitute models within a provider, but cross-provider
changes require the same `ctx.session.switchModel()` used by quota fallback.
If a stale primary request has already resolved the previous provider when a
switch occurs, it is rejected before that dispatch; submit the request again
if needed. Requests already sent are not cancelled. Auxiliary title, compaction
and transient generation requests retain native model resolution while forced.
A provider error is not automatically redirected in forced mode. See the
[OpenCode server plugin API](https://opencode.ai/docs/build/plugins/server/).

### Account isolation and recovery

- The CLI account identity is verified when a fresh reading is taken. Claude
  uses its own `claude auth status` before and after the control-only usage
  lookup; Codex uses `account/read` on the same App Server connection as
  `account/rateLimits/read`. The identity must be sufficient to distinguish
  accounts: Claude email and organization; Codex email and personal plan or
  an explicit workspace/account ID. Only SHA-256 fingerprints of those
  identity fields, not raw credentials or emails, are persisted.
- Automatic admission fails closed when account identity, usage data or
  the required applicable calendar window is unavailable. The report still
  displays provider usage when it can be parsed. A verified alternative
  may be used. Do not treat unknown usage as zero.
- Each fresh sample is shared for the configured `pollSeconds` (60 in the
  preset) and is invalidated at observed resets or day boundaries. A login
  change is detected on the next fresh read; run `/quota-refresh` immediately
  after switching accounts to avoid using a still-cached old snapshot. The
  OpenCode provider connection **must match** its CLI's active account.
- Automatic quota holds are calculated from the fresh window data, not
  durable meter-wide holds that could survive a different login. Provider
  error cooldowns and resize records are keyed by provider, account
  fingerprint and detected subscription type. A known dispatch identity
  is used for subsequent provider failures when possible.
- Passive recovery uses the earlier of a known eligibility boundary and the
  normal poll/recheck cadence to let a changed account or quota recover.
  Recovery never creates work. Prompt, tool and final model-resolution hooks
  still enforce routing; a changed cross-provider selection stops a stale
  request before the wrong provider is dispatched. Manual selections and
  effort variants are preserved according to the existing routing rules.
- Concurrent admissions share quota reads, narrow serialized storage writes,
  and a resize barrier that rechecks overlapping dispatches. Pause and resume
  preserve their earlier location-wide semantics.

### Shogi routes

| Agent | Primary and effort | Cloud fallback and effort |
| --- | --- | --- |
| Ōshō · Controller | GPT-6.2 Sol · Medium | Claude Sonnet 5.5 · Medium |
| Kinshō · Requirements | Claude Sonnet 5.5 · High | GPT-6.2 Sol · High |
| Kakugyō · Architecture | Claude Opus 5.5 · Xhigh | GPT-6.2 Astra · Xhigh |
| Fuhyō · Implementation | Claude Opus 5.5 · High | GPT-6.2 Astra · High |
| Ginshō · Validation | GPT-6.2 Astra · High | Claude Opus 5.5 · High |
| Keima · Adversarial review | GPT-6.2 Astra · Xhigh | Claude Opus 5.5 · Xhigh |
| Kyōsha · Research | GPT-6.2 Sol · Medium | Claude Sonnet 5.5 · High |
| Hisha · Presentation | GPT-6.2 Sol · Low | Claude Sonnet 5.5 · Medium |

### Last resort (any configured provider outside the subscription budgets)

Add a global default directly to the plugin's `options` object, alongside `budgets` and `agents`:

```json
"lastResort": "local/my-model"
```

The reference is an example, not a built-in model. Replace it with the exact ID of a model already configured and enabled in OpenCode (for example an Ollama, llama.cpp, vLLM or separately billed OpenAI-compatible provider). A variant suffix such as `local/my-model#fast` is supported if the model exposes it. The plugin does not create providers or manage their credentials. Use a provider ID outside `budgets`; it will not be queried for subscription quota or subject to plugin quota cutoffs, but its own pricing, rate limits and availability still apply.

Per-agent overrides are also supported:

```json
"agents": {
  "osho": {
    "fallback": "claude-agent/sonnet#medium",
    "lastResort": "local/controller-model"
  },
  "kinsho": {
    "fallback": "openai/gpt-6.2-sol#high",
    "lastResort": null
  }
}
```

Merge the snippets into your existing options; do not replace the other agent assignments. A missing per-agent key inherits the global value; explicit `null` disables the third tier for that agent. The existing primary models and secondary `fallback` references are unchanged.

Routing priority is always **primary → fallback → last resort → blocked**. The third tier is eligible only when neither metered candidate is eligible, including missing quota readings or provider failures. It must appear in OpenCode's enabled model catalog and respects the same failure cooldowns as the other candidates. Once the secondary or primary becomes eligible again, selection recovers automatically (primary takes precedence). The passive recovery timer never creates or resumes a request. Manual selections outside the configured route remain manual.

## Migration and limitations

The automatic policy is **the default for shared provider budgets** in 0.7.0.
The older preset is in [examples/opencode-legacy.json](examples/opencode-legacy.json).
It explicitly sets `legacySession: true`, preserving 0.6's session-only,
non-rollover daily counters and durable window holds. To upgrade your
corporate subscription, do not set legacySession. Remove the old fixed
`windows.daily.switchAt: 20` value to let the new daily pacing derive its
allocation from the active long window. A numeric override now means a
fixed daily **accrual** in automatic mode, which can be too large for monthly
spend if copied from a weekly configuration. Existing per-agent threshold and
older explicit model-map routes remain supported as before. `reserveMinutes`
from old versions is still ignored.

This plugin limits **observed** usage at admission, not the actual cost of
in-flight requests. Provider rounding, delayed telemetry, other clients,
parallel requests and changing account connections can cause overshoot; the
reserve and poll cadence are a safety margin, not an exact billing cap.
Enterprise usage data is experimental and may vary by CLI version or account.
No raw OAuth tokens, direct private API calls, screen scraping, or session
token-cost estimation are used. If a valid account-level monthly amount is
not exposed, the plugin reports unknown and uses only verified alternatives.

## Provider evidence

- Claude: the signed-in CLI's experimental `get_usage` control message with
  `skip_behaviors: true`; no prompt or model generation. It maps structured
  `rate_limits.spend` enabled amounts expressed as minor units plus exponent,
  and the older enabled `extra_usage` fields with currency and decimal-place
  metadata. The structured report is preferred if both exist, and USD values
  are converted to real usage percentages. Never use session cost as account
  spend. The captured Enterprise response in
  [T3 Code issue #10155](https://github.com/pingdotgg/t3code/issues/10155)
  demonstrates this shape. It is not a guaranteed stable API contract.
  [Claude CLI reference](https://code.claude.com/docs/en/cli-reference).
- Codex: [App Server auth/account and rate limits](https://developers.openai.com/codex/app-server).
  A separate exact model-ID bucket is protected when returned; explicit model
  bucket mappings must be present. No dollar-only Codex account support is
  claimed here because that transport only supplies the current known quota
  windows in this plugin.

## Verification

Node 20 or newer. Run `npm test` from the plugin directory to exercise the
offline suite, including both legacy and automatic policies, subprocess
protocol fixtures, monthly minor-unit conversion, calendar periods and
rollover, model and account isolation, resize persistence/reset/expiry,
dispatch concurrency, status wire and UI, forced routing (including unmanaged and
nested child sessions, undo journaling and mode changes), and recovery. The optional
`npm run test:opencode` needs an installed OpenCode v2 server and uses loopback
fixture providers. The authenticated corporate account must be checked on
its own server using the standalone diagnostic and `/quota-status`.
