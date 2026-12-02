# OpenCode Quota Switch 0.5.0

This OpenCode v2 server plugin gives each Shogi agent a primary model and a cloud fallback, both protected by a shared budget on each subscription. The agent's primary and effort come from `agents.<id>.model`. The fallback and its effort come from `plugins[].options.agents.<id>.fallback`.

## Install the Claude Max and ChatGPT Plus preset

1. Use a current OpenCode v2 release with the `experimental.model.resolve` session hook, such as 2.3.x. Extract the ZIP into `~/.config/opencode/plugins/`. The entry point should be `~/.config/opencode/plugins/opencode-quota-switch/index.js`.
2. Merge the supplied `opencode.json` into `~/.config/opencode/opencode.json`. Use its root `model` and `default_agent`, its eight agents' model values, and exactly one entry for this plugin with the supplied options. Keep your existing prompts, permissions and other plugins. If you previously used another provider for these agents, remove its obsolete custom provider entry from the file that defines it and replace its old primary and fallback references. A project configuration can override global model assignments. The plugin package path is `./plugins/opencode-quota-switch`. [Bundled opencode.json](examples/opencode.json) · [OpenCode config locations](https://opencode.ai/docs/config/)
3. On the OpenCode server, sign in with `claude auth login` and `codex login`. In OpenCode, use `/connect` to select **Claude Agent** with the Claude Code login and **OpenAI** with the ChatGPT login. The CLI meters must use the same accounts and workspaces as these connections. This preset assumes one subscription per provider. Claude Code's plan login can be overridden by an API key or cloud configuration. Use subscription credentials and keep optional paid overage off if you need a fixed bill. [OpenCode Claude Agent](https://opencode.ai/changelog/v2.2.3) · [Claude plan billing](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
4. Run the checks below as the OpenCode server user. The quota diagnostic reads both subscriptions without submitting a model prompt. It prints actual percentages and reset times. In OpenCode, verify the requested models and effort variants in `/models`. The `opus` and `sonnet` aliases follow Claude Code's catalog. If your catalog offers a pinned ID and you use it, update its routing references and its entry in `modelScopes`. [Claude Agent catalog](https://github.com/anomalyco/opencode/blob/dev/specs/v2/claude-agent-provider.md)

```sh
node ~/.config/opencode/plugins/opencode-quota-switch/quota-status.js --both
opencode service restart
opencode plugin list
```

An existing session still on a model outside its agent's new primary and fallback counts as a manual selection. The plugin leaves it alone. Select the agent's model in that session to put it back under routing.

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

## Check quota and control routing

Type **`/quota-status`** in the OpenCode terminal or Desktop. In an agent session, the first lines show where the next request will go and any scheduled primary hold. The primary provider appears first. Each five-hour or weekly window gets its own usage bar, used and remaining percentages, configured cutoff, and reset time in your local timezone. Scroll for the other provider, applicable model limits and routing details. The terminal accepts the arrow keys to scroll and Esc or Enter to close.

Green means the window is below its warning range. Amber starts ten percentage points before that window's configured cutoff. Red means the cutoff has been reached. In plain text the same bars carry labels for near and reached cutoffs. Dotted bars say **Usage unknown** when a reading is missing. The read-only dialog shares the router's quota cache. The standalone `quota-status.js` diagnostic also shows bars and local resets. Its CLI reads raw provider usage independently of the routing configuration. [Preview with an active fallback](docs/quota-status-preview.png)

For an upgrade, move the previous `opencode-quota-switch` folder outside `plugins/` before extracting the ZIP, so old sample files are removed from the install. After merging your config, restart the OpenCode service and reopen the terminal UI or reload the desktop window. If your config already uses the dual subscription preset, you can keep it as it is. [OpenCode terminal plugins](https://opencode.ai/docs/build/plugins/cli/) · [OpenCode Desktop plugins](https://opencode.ai/docs/build/plugins/gui/)

Normal work uses a candidate while every applicable five-hour window is **below 85% used** and every applicable weekly window is **below 90% used**. Either cutoff blocks it for automatic traffic, including traffic arriving from the other provider. A healthy primary always wins. If neither candidate has sufficient verified quota, the session is **blocked** before its next provider request. The error lists the blockers and ends with: *Use /quota-refresh after an external reset, or /quota-pause to bypass plugin limits.* `/quota-status` then shows `Next request  blocked`. A blocked request is not queued. Send it again once a candidate is eligible.

Three commands control routing for the whole OpenCode location (the project directory). They work from any session or from no session, and in both budget and legacy mode:

- **`/quota-refresh`** reads every configured quota meter immediately, once per meter. The reading ignores the cache, any reading already in progress and any stored hold. It is meant for a provider limit that was reset early or raised. A fresh reading below the cutoff clears that hold. A reading still above the cutoff rewrites the hold with the new reset dates. An unusable reading keeps the hold. A provider cooldown is cleared only when it came from a quota error, has not changed since the command started, and the fresh reading for that model is below every cutoff. Outages, failed healthchecks, legacy 429s that still need a healthcheck and older unclassified cooldowns stay. The command then updates the current session's selected model. Other sessions pick up the new state at their next request. It never probes a model and never resumes work.
- **`/quota-pause`** turns the plugin off for this location until `/quota-resume`, including across a service restart. While paused, no hook blocks, switches, retries, reads a meter, probes or writes. Every session keeps its selected model, and OpenCode's own retry decisions stand. Child sessions and error-only routes are covered too. Scheduled selection checks are skipped. `/quota-status` still works and shows the pause and its start time, the selected models and any stored dated holds, with *Usage not measured while paused*. If the pause cannot be saved, the notice says it lasts until restart. `/quota-refresh` while paused only reports what it reads. Nothing is written, cleared or switched.
- **`/quota-resume`** ends the pause. It discards cached readings, restores the scheduled selection checks, and updates the current session's selected model against a fresh reading. It never probes a model and never resumes work. Other sessions update at their next request. A model you chose by hand while paused is never overwritten.

A later command supersedes an earlier one that is still running, and work begun before a pause or resume discards its result. The TUI shows each command's confirmation in the active session. An agent without a configured fallback, or a session on a manually selected model, is never switched by a command.

These percentages are starting values. Model turns have variable cost. Work already dispatched, parallel sessions and other clients can draw down more than the nominal margin. If a final Opus job normally costs 12 percentage points and in-flight work can add 6 more, allow 18 points and switch by 82% in that window.

## Routing and reset behavior

- The provider budget covers the configured agents' primaries and fallbacks on that provider. Automatic switching uses the agent's own two models. Where a session uses another selection, the dispatch guard still protects models on budgeted providers. A provider outside the configured budgets is outside this guard.
- The credentialed CLIs return one shared sample per provider and plugin instance. The preset reuses it for up to 60 seconds and fetches on demand. A missing, malformed or expired required reading makes the candidate ineligible until a usable reading arrives.
- OpenCode stores blocked windows and provider reset times durably. Normal work skips a candidate during a dated hold. When a session is held, the plugin schedules a selection check for the first time **either** candidate could be eligible. A candidate held by multiple windows must clear every applicable window. At that time it checks the meter and switches the session's selected model if needed. The primary wins when both qualify. The check only changes the selection. It never starts, queues or resumes work. When a reset time is unknown, it rechecks at the configured interval. Provider errors use the supplied retry deadline or the preset's 120-second cooldown. Selection checks are stored in OpenCode plugin storage and restored when the service loads the plugin, including overdue checks after a restart. `backgroundRecovery: false` disables them. Records left by older versions never produce a continuation. An old record still matching its session acts only as a selection check. Any other old record is removed.
- Routing switches the session at prompt admission, after tools and at eligible retries. The final model-resolution check also covers auxiliary calls. If quota changes after admission and the final check requires a different provider, OpenCode's resolve hook permits only a same-provider substitution. The plugin then stops the stale call before dispatch and switches the session's selection for the next request. Retryable model errors can switch and retry in the same turn. An ambiguous partial failure follows OpenCode's retry decision. [OpenCode session hooks](https://opencode.ai/docs/build/plugins/server/)
- The plugin's cutoffs and a provider-level account limit apply independently. `/quota-pause` bypasses only the plugin's own limits. Other applications and agents outside the configured routes can still spend those accounts. Any billing or credit settings configured directly with the providers continue to apply.
- `reserveMinutes` from earlier versions is accepted and ignored.

## Quota sources

**ChatGPT Plus.** The plugin sends `account/rateLimits/read` to `codex app-server`. It uses the five-hour and weekly windows for the configured bucket, including account-level restrictions, reset timestamps, and a separate exact model-ID bucket when the server returns one. For a model-specific bucket with a different ID, map it explicitly in the provider budget, e.g. `"modelBuckets": { "gpt-6.2-astra": "<observed bucket ID>" }`. An explicitly mapped bucket must be present for that model to be eligible. `quota-status.js --both` prints the bucket IDs. A cap the provider does not report can only trigger routing when the provider returns an error. [Codex app-server rate limits](https://developers.openai.com/codex/app-server) · [Protocol schema](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/json/v2/GetAccountRateLimitsResponse.json)

**Claude Max.** Use Claude Code 2.1.270 or newer with the experimental `get_usage` control request. The plugin sends one control message with `skip_behaviors: true` to the signed-in CLI and receives the five-hour and weekly utilization and dates. It also applies any reported weekly cap for the family assigned in `modelScopes`. An Opus-specific limit affects Opus routes while Sonnet remains available if its own limits allow. The CLI keeps control of its credentials. If its experimental response changes, the meter becomes unavailable and normal routing requires a verified alternative. The diagnostic supports `--claude` for Claude alone and a Codex bucket ID for a single Codex bucket. [Claude CLI usage protocol and sample](https://github.com/anthropics/claude-code/issues/92080) · [Claude Code usage reader](https://ccam.dev/en/features/usage/) · [Claude plan windows](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-max-or-ultra-plan)

## Verification and compatibility

Use Node 20 or newer. Run `npm test` in the extracted directory for the offline suite. It checks the eight assignments, both quota transports, reciprocal fallback, missing data, account and model limits, persisted resets, provider errors, passive selection checks, and the pause, resume and refresh commands. `npm run test:opencode` exercises an installed OpenCode v2 server against loopback fixture providers.

Existing configurations that use per-agent `threshold` rules retain their earlier behavior. The [legacy routing guide](docs/legacy-routing.md) describes those options.
