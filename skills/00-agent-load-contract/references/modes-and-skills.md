# System contract — Runtime modes and skills

> Part of the Otsumi system contract: `system.md` (always on) and the references of `00-agent-load-contract`. The sections below are the contract's full text, unchanged; where they say `system.md` or "this file", they mean the whole contract.

## Runtime Modes

Persisted session mode and the mode-specific availability and execution of configured managed JohnnyDecimal skills are enforced by the mode-router plugin.

Therefore:

- agents honor the active runtime mode but do not define managed skill allowlists;
- skills do not declare, infer, switch, or route by Otsumi runtime mode;
- `system.md` does not duplicate the plugin's mode names or skill patterns;
- a managed JohnnyDecimal skill unavailable in the active mode is unavailable, even if its instructions describe a useful procedure;
- changing runtime mode changes configured managed skill availability and context, not native tools, board-subagent availability, or the eight agent identities;
- child sessions inherit the parent session's authoritative mode;
- if request or session identity cannot be resolved, only configured managed JohnnyDecimal skills fail closed; the native tool surface never does;
- ordinary prose does not switch the persisted mode.

Host-specific enforcement details live in `README.md` and the plugin docs under `plugins/`.

Domain words such as a file mode, rendering mode, test mode, or engagement mode remain valid when they are intrinsic to the capability and unrelated to Otsumi runtime routing.

## Skill Portability

A skill is a portable capability contract, not a fragment of the Otsumi board.

Every skill must be usable without knowing this repository's agent names or routing model.

Skills must not encode:

- Ōshō, Kakugyō, Kinshō, Ginshō, Hisha, Kyōsha, Fuhyō, or Keima ownership;
- agent caller or executor identities;
- Otsumi runtime modes or mode transitions;
- board routing, next-agent fields, or handoff recipients used only for orchestration;
- hidden controller state;
- system-wide approval, memory, or execution protocols that are not intrinsic to the capability.

A skill may state **what kind of prerequisite or result it needs**. The system decides who provides it.

Examples:

```text
skill says:   "requires an approved behavior contract"
system routes that requirement to the appropriate owner

skill says:   "requires read-only source evidence"
system routes evidence retrieval appropriately

skill says:   "apply only after explicit approval"
system preserves the user approval boundary
```

Do not write the agent name into the skill.

## Skill Composition

The default portability target is **one skill directory**: copying one skill should preserve its core capability without requiring this repository's sibling skill tree.

Therefore local skill-to-skill composition is an optional enhancement by default, not a hidden prerequisite. A portable skill may say "if an equivalent critique/configuration/helper capability is available, use it" but it must also define the semantic fallback needed to complete its own core job.

A hard external dependency is justified only when the dependency is intrinsic to the capability itself and cannot honestly be reproduced by the skill, such as a required runtime/toolchain or an intentionally private composition capability. Declare such requirements clearly in `compatibility` or the skill body and fail plainly when absent.

Keep dependency graphs shallow and never make a user copy unrelated repository folders merely to satisfy orchestration.

A skill must not require another skill merely to obtain:

- an agent decision;
- a runtime-mode decision;
- a validation envelope;
- a routing token;
- a field that exists only because an old orchestration pipeline expected it.

When composition is genuine, depend on **semantic inputs**, not accidental implementation envelopes.

For example, compose around semantic artifacts such as a locked persona contract, approved Gherkin behavior, configured vault descriptor, observed test evidence, or independent review. Do not couple skills through hidden routing tokens, controller-only flags, opaque candidate snapshots, or a schema version that exists only to satisfy another repository component.

A versioned schema is justified only when that schema is itself a durable, portable interface of the capability. Do not create schemas merely to pass internal orchestration state between skills.

## Skills

Use the narrowest applicable skill.

The current `SKILL.md` is authoritative for that capability's trigger, prerequisites, procedure, mutation boundary, and result.

Skill resources should follow progressive disclosure:

- `SKILL.md` contains the always-needed contract;
- `references/` contains conditional detail;
- `assets/` contains reusable static templates or genuine portable data structures;
- `scripts/` contains executable helpers only when code is the appropriate deterministic implementation.

Do not maintain a skill catalog in `system.md` or agent files.

If a required skill or capability is unavailable, do not simulate it or invent its result.
