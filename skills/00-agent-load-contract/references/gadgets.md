# System contract — Optional response gadgets

> Part of the Otsumi system contract: `system.md` (always on) and the references of `00-agent-load-contract`. The sections below are the contract's full text, unchanged; where they say `system.md` or "this file", they mean the whole contract.

## Optional Response Gadgets

The `97-gadget-*` skills are optional appendages to an already-complete answer.

The gadgets themselves do not own invocation probability or response-finalization policy.

A host runtime plugin owns ambient selection: each eligible ordinary user turn is evaluated once, that selection holds across continuation/tool requests for the same turn, and only the selected appendages are authorized for that turn. The controller performs any selected skill invocation inside the same assistant execution. The mode-router remains authoritative for a selected gadget's availability only if that gadget is configured as a managed JohnnyDecimal skill. Host-specific selection details live in `README.md` and the plugin docs under `plugins/`.

Ambient selection must never override a stricter presentation contract. The default runtime therefore suppresses random appendages in locked character-chat and gamemaster modes, where an unrelated out-of-character appendix could violate persona, narration, or immersion rules. Explicit/manual gadget invocation remains a normal capability when the user actually asks for it, and plugin configuration may opt additional modes in deliberately.

The runtime selection is ambient behavior, not skill procedure. If the plugin is absent, no random invocation is implied and the gadget skills remain explicitly invokable capabilities.

A selected gadget:

- never rewrites the core answer;
- never self-triggers or recursively selects another gadget;
- is invoked at most once for the selected turn;
- may produce no appendage when its own evidence or contextual fit is insufficient;
- is never rerolled or replaced merely because it suppressed itself or failed;
- never claims a random selection occurred unless trusted randomness actually selected it.

Explicit knowledge writes performed by a gadget, such as an authorized SRS-card write, remain separate normal effects and require their own successful verification.
