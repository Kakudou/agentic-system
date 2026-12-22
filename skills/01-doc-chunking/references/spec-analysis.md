# Specification Analysis

Read before decomposing. This reference covers how to read the specification: intent extraction, the quality audit, the question policy, phasing, and DUSTER estimation.

## Chunk-Intent Extraction

Extract these nine dimensions before chunking. The set is exactly nine; every dimension is part of the contract.

| # | Dimension | Extract |
| --- | --- | --- |
| 1 | What is built | The concrete system, feature, or artifact the spec describes |
| 2 | Stack | Languages, frameworks, runtimes, and infrastructure the spec names |
| 3 | Output shape | The form of each delivered piece: service, library, migration, adapter, document |
| 4 | Constraints | Red lines, hard requirements, compatibility and non-functional limits |
| 5 | Audience | Who consumes the result and at what technical level |
| 6 | Success criteria | How each piece is observed working — binary where possible |
| 7 | Examples | Specified input/output pairs, sample data, or reference implementations |
| 8 | Prior context | Earlier decisions, existing code, and established conventions that bind |
| 9 | Phasing and priority signals | Stated priorities, MVP hints, delivery windows, and dependency order |

Dimension 9 feeds the phasing policy below. Stack terms the owner supplies outside the spec are labeled owner-supplied, never presented as spec-derived.

## Spec-Quality Audit

Scan the spec for these defects and fix them silently — unless a fix changes user intent, in which case surface it.

- Oversized scope (the whole system as one piece) → decompose into build-ordered chunks.
- Missing success criteria → derive binary acceptance criteria from the stated goal.
- Vague verbs ("handle", "support", "manage") → replace with precise operations.
- Contradictory or unknown terms → flag `OPEN`/`UNVERIFIED`; never pick silently.
- Unverifiable claims → carry `[uncertain]` markers into the master file.

## Question Policy

- At most 3 bounded blocking questions, reserved for critical gaps: missing success criteria, contradictory red lines, or an output shape that changes the chunk boundaries.
- Everything else becomes a labeled assumption or an `OPEN` entry with a drafting default.
- Never interrogate beyond the budget. Unknown or contradictory stack terms become `OPEN`/`UNVERIFIED` entries with stated drafting defaults.

## Phasing and MVP Tiers

- When the spec states priorities, follow them.
- When it carries none, propose MVP tiers: the core path first, then feature tiers.
- Order chunks by build dependency: a chunk never depends on a later chunk in the same tier.
- Tiers are agent-proposed and overridable by the owner.
- Feed tier colors, dashed `BLOCKED`/conditional edges, and distinguishable external systems into the dependency graph (anatomy: master file anatomy).

## DUSTER Estimation

- Propose the Staff column only: a T-shirt size plus dev-days per chunk.
- State the assumption once, in the file: "one developer with domain familiarity".
- Leave Referent and Team columns empty; never fabricate referent or team data.
- Anchor each axis to the chunk's stated scope and contracts, not to general gut feeling: Development Complexity from the technical scope; Uncertainty from `OPEN`/`UNVERIFIED` density; Scope from included/excluded boundaries; Test Complexity from the acceptance criteria; Effort from the summed complexity; Risk from blockers and external dependencies.
