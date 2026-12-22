---
name: 00-agent-load-contract
description: "Load the full Otsumi system contract that the always-on system.md condenses: ownership, routing, evidence, execution, review independence, safety, and the development, character-dialogue and tabletop flows. Use once per session before the first state-changing action, before starting one of those flows, and again after context compaction."
metadata:
  version: "1.0"
  opencode/slash: "false"
---

# Load the Otsumi System Contract

`system.md` is always on and binding, but it is a condensed summary. This skill holds the complete contract in its references. Nothing here or in a reference weakens `system.md`, and nothing in `system.md` replaces reading a reference this skill requires.

This skill is the system contract delivered through progressive disclosure, not a portable capability. It names board roles and system routing by design; the Skill Portability rules govern capability skills, not this one.

## Load Order

Load once per session before the first state-changing action — a file write, a command, or any external effect — and read:

1. [core.md](references/core.md) — architecture, board, routing, evidence, execution, review independence, conflict handling, design rule.
2. [safety.md](references/safety.md) — safety and domain authorization.

Before starting a flow, read its reference:

- [flows/behaviour-dev.md](references/flows/behaviour-dev.md) — development that changes observable behavior.
- [flows/dialogue.md](references/flows/dialogue.md) — an ordinary character conversation, before the first character reply.
- [flows/tabletop.md](references/flows/tabletop.md) — tabletop roleplay or game-master work, before the first scene.

Read only when relevant:

- [modes-and-skills.md](references/modes-and-skills.md) — authoring or changing a skill, or any question about runtime modes, skill portability, composition or availability.
- [research-and-knowledge.md](references/research-and-knowledge.md) — research or evidence retrieval, public-repository investigation, any Obsidian vault work, or any durable-memory read or write.
- [gadgets.md](references/gadgets.md) — an optional response gadget was selected or explicitly requested.

## Reload Rule

After context compaction, or when it is unclear whether the references are still in context, load this skill again and re-read what the work requires before the next state-changing action.

## Boundaries

- Do not summarize a reference in place of reading it when it is required.
- If a required reference cannot be read, say so and do not perform the state-changing action that needed it.
- The contract changes only in this repository: a change to a reference and to its condensed line in `system.md` is made together, so the two never disagree.
