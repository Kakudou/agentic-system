# Legacy per-agent thresholds

This guide covers existing configurations that set `threshold` on individual agents. The Claude Max and ChatGPT Plus setup uses shared provider budgets. Its installation instructions and agent assignments are in the [main guide](../README.md).

## Configure a route

In the plugin's `options.agents`, the key is the exact OpenCode agent ID. The following two entries illustrate different policies. A route can point to any distinct, enabled model in the project's catalog, including a model on another provider. Append `#variant` if you want a specific fallback effort.

```json
{
  "osho": {
    "fallback": "claude-agent/sonnet#medium",
    "threshold": { "meter": "codex", "switchAt": 80 },
    "recheckSeconds": 300
  },
  "hisha": {
    "fallback": "claude-agent/sonnet#medium",
    "recheckSeconds": 120
  }
}
```

In this example, Ōshō switches when Codex reaches its cutoff or its primary is unavailable. Hisha switches on a provider error and checks recovery every two minutes. Omit an agent's routing entry (or set its `fallback` to `null`) to keep its native primary only.

## Quota resets

Legacy agents configured with the same Codex threshold share the 80% cutoff for the five-hour and weekly Plus windows. At a prompt or tool boundary, a reading at or above the cutoff switches the agent to its configured fallback. Codex reports each window's next reset as an absolute Unix timestamp in seconds. The plugin uses that time directly. Reaching 80% near the end of the five-hour window can mean a wait of only a few minutes. [Codex rate limit fields](https://developers.openai.com/codex/app-server)

| Windows at or above 80% | Earliest return to the primary |
| --- | --- |
| Five-hour only | The five-hour window's reported reset. |
| Weekly only | The weekly window's reported reset. |
| Both | The later of the two reported resets. |
| A blocking window has no date, or the report also indicates an unexplained account limit | Wait out any known blocker, then re-read the quota meter. Restore when the enabled windows are below the cutoff and the meter clears any account-level block. |

For example, suppose five-hour usage is 82% and resets today at 14:10 UTC. If weekly usage is 54%, the agent can return at 14:10. If weekly usage is 84% and resets on Monday, the agent waits until Monday. Each returns to its own primary and effort in the same OpenCode session.

OpenCode's durable plugin state holds the blocking window names and reset timestamps. The `quota-reset/` records are shared by agents with the same named meter, bucket, enabled windows and cutoffs. Times in those records are Unix milliseconds. The `session/` records retain the agent's original model, fallback and next check time. Reopening the server restores the timers. New sessions honor an existing hold immediately. The saved deadline stays in effect until it passes, even if an allowance is manually reset early. [OpenCode plugin storage](https://opencode.ai/docs/build/plugins/server/)

During a dated hold, the agents serve work on the fallback. Recovery makes no quota queries or requests to the primary until the deadline. At a fully dated reset, an idle timer restores the primary from state with zero inference calls. The next prompt or tool boundary checks current usage, so a new block caused by another client can keep the agent on the fallback. The default `onUnknown: "keep"` allows a previously confirmed reset to take effect when this fresh meter read is unavailable. With incomplete reset information, a held agent waits for a usable reading.

## Provider errors

A connection failure, authentication error, missing primary, timeout or provider 5xx can select the fallback independently of quota. The default outage recovery interval is five minutes. A successful healthcheck lets the agent return to its primary. A 429 accompanied by a matching exhausted or threshold-crossed quota window uses the reset workflow. A 429 while the meter is below threshold uses provider recovery. A longer HTTP `Retry-After` is honored. If a quota block and an independent outage overlap, both must clear.

Switching updates the existing session. A retryable provider failure can continue on the fallback in the same turn, within OpenCode's attempt limit. For a terminal failure that could have interrupted a partially delivered response, the fallback is selected for the next request. Permission denials, content filters, invalid prompts, and tool failures retain OpenCode's normal handling. Manual changes to another model or agent take precedence. Session ownership and cooldowns survive a server restart. [OpenCode hooks](https://opencode.ai/docs/build/plugins/server/)

## Pause, resume and refresh

The `/quota-pause`, `/quota-resume` and `/quota-refresh` commands described in the [main guide](../README.md#check-quota-and-control-routing) are registered for legacy, per-agent and error-only routes too. They apply to the whole OpenCode location and need no session.

- `/quota-pause` stops all routing until `/quota-resume`, including across a restart. No threshold check, cooldown, healthcheck probe, timer or model switch runs while paused. Every session keeps its selected model, and OpenCode's own retry decision stands.
- `/quota-resume` reads the meters again, restores the saved recovery timers, and updates the current session's selected model. It never runs a healthcheck. A session that still needs one keeps its fallback until normal recovery.
- `/quota-refresh` reads each configured meter immediately and rewrites, clears or keeps each `quota-reset/` hold from that reading. A cooldown recorded from a metered 429 is cleared once every threshold for that primary is below its cutoff again. An outage, a failed healthcheck or a 429 below the threshold, which still needs a healthcheck, stays. If the current session sits on its fallback only because of a quota hold, it returns to its primary now, before the journaled check time. The command never probes a model.

## Metering and recovery options

- When a client opens a session without an explicit agent ID and your **default** agent has a fallback, set `options.defaultAgent` to the same ID as OpenCode's `default_agent`. This enables its threshold check on the first prompt.
- `pollSeconds` sets the normal quota cache lifetime, 60 seconds by default. Admission and tool boundaries use it outside a saved hold. At the first work boundary after a reset the meter can refresh. Concurrent work or another account client can cross the threshold between samples.
- `recheckSeconds` defaults to 300. It controls retries for provider errors and quota with missing reset information. A known quota deadline can be sooner or later. `backgroundRecovery: false` performs recovery at the next prompt or tool boundary after the deadline.
- For a provider outage, the default healthcheck sends the primary a short, stateless “Reply with just OK.” request. It uses the selected model and effort and can consume quota or incur charges. Probes share in-flight work for the same model, variant and health endpoint. They never send conversation history or invoke tools. To use a model-specific readiness service, set `healthcheck` on that agent to `{ "url": "https://gateway.example/ready/planner", "bearerEnv": "MODEL_HEALTH_TOKEN" }`. Return a 2xx only when the same model and account can serve work. `bearerEnv` is optional. [OpenCode stateless generation](https://opencode.ai/docs/build/plugins/server/)
- `timeoutSeconds` bounds metering (default 6). `healthTimeoutSeconds` bounds recovery probes (default 15).
- `threshold.windows` can override either Codex window. For example, `"windows": { "fiveHour": { "switchAt": 85 }, "weekly": null }` monitors only the five-hour window. Percentages mean **used**.
- To reserve 20% of the five-hour allowance while using the full weekly allowance, keep `threshold.switchAt` at `80` and set `threshold.windows.weekly.switchAt` to `100`.
- To read a different Codex bucket, add a named entry under `options.meters`, for example `"team": { "type": "codex", "bucket": "your-limit-id" }`, then set `threshold.meter` to `"team"`.
- For another provider, a named meter can use HTTP. For example, `"lab": { "type": "http", "url": "https://gateway.example/quota", "usedPercentPath": "account.usedPercent", "bearerEnv": "QUOTA_TOKEN" }` reads a numeric 0–100 percentage from JSON. Set `threshold.meter` to `"lab"` on the relevant agents. HTTP meters and error-only routes work independently of the Codex CLI.

## Upgrade and verification

To migrate an older per-agent Codex threshold to reset-based recovery, remove `resumeAt` from that threshold and its per-window overrides, then restart OpenCode. Explicit `resumeAt` settings retain the 0.2 percentage-based recovery policy and its healthcheck. Percentage-only HTTP meters continue to use that policy.

When upgrading from 0.1.0, replace the plugin directory and replace its old options with the new `options.agents` block. An explicit 0.1 `primaryModels` and `fallback` pair is supported when `options.agents` is absent. An unconfigured installation registers no model routes.

In the extracted plugin directory, run `npm test` with Node 20 or newer. The offline suite exercises the bundled Shogi configuration, single- and dual-window deadlines, missing reset dates, shared state across restarts, zero-probe quota recovery, independent outages, shared quotas with distinct thresholds, manual overrides, the pause, resume and refresh commands, loopback HTTP and the Codex stdio protocol.

On a Linux or macOS machine with the OpenCode v2 CLI, `npm run test:opencode` starts an isolated server with loopback fixture providers. It checks deadline-based quota recovery without a model probe, a retry to the backup after an unrelated 429, failed and successful outage healthchecks, and pause and resume. It uses fixture credentials and quota readings.
