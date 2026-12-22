---
name: 05-dev-bdd-doctrine
description: "Apply a seven-phase BDD delivery doctrine to behavior-changing development: define observable behavior, challenge traps, plan sprints from an accepted decomposition, prove RED, implement minimal GREEN, refactor without changing behavior, and close each MVP tier with independent quality evidence. Use when development changes observable behavior and needs a behavior contract, evidence gates, or sprint planning over MVP tiers and chunks. Not for prose-only work, nor for mechanical edits when an existing repository convention already provides an equivalent executable contract."
metadata:
  version: "3.0"
  opencode/slash: "true"
---

# BDD Delivery Doctrine

Use this methodology for behavior-changing development.

```text
behavior contract                 ← criteria, produced once per scope
      ↓
trap analysis
      ↓
sprint planning (decomposition + tier selection)
      ↓
RED evidence                      ┐ per chunk, dependency order,
      ↓                           │ inside each sprint
minimal GREEN                     │
      ↓                           │
behavior-preserving refactor      ┘
      ↓
consolidation pass (sprint scope, behavior-preserving)
      ↓
independent quality closure (tier gate)
      ↓
next sprint tier … or completion
```

Discipline scales with the task. Ceremony does not.

## Usage

`/05-dev-bdd-doctrine {development-task}`

## Load Order

Always read:

- [seven phases](references/phases.md)
- [evidence gates](references/evidence-gates.md)

When behavior definition or trap analysis is required, also read:

- [Gherkin and trap rules](references/gherkin-and-traps.md)

When sprint planning or a sprint cycle is in play, also read:

- [Sprint cycles](references/sprint-cycles.md)

## Scale the Doctrine

| Change class | Minimum discipline |
|---|---|
| mechanical/trivial | focused RED → GREEN → optional behavior-preserving cleanup |
| meaningful behavior change | all seven phases |
| major/high-risk change | all seven phases plus stronger requirements definition and independent review |

Do not manufacture Gherkin, a new test framework, or a giant plan for a truly mechanical edit when an existing repository convention provides an equivalent executable contract.

Meaningful public behavior changes use the full sequence.

### Trigger

- Spec or design-document input at the meaningful or major change class: the doctrine fires.
- An already-accepted behavior contract is skipped: the contract is the unit, not a re-derivation input.
- Mechanical/trivial change: the focused path above wins.
- Single-chunk specification: still produce a minimal chunking file as the decomposition record.

Criteria-first routing: the input contract for sprint planning is the accepted criteria — the spec or design document when present, plus the Phase 1 and Phase 2 outputs. A bare idea is not a decomposition input; it routes through Phase 1 first.

## Optional Integration

When `01-doc-chunking` is installed, it is the preferred local decomposition provider; an equivalent decomposition capability is also valid. The doctrine remains complete without it.

When no provider is installed, perform the decomposition method directly from the accepted criteria: the method is the capability; the provider is an optimization.

## Non-Negotiable Invariants

- No sprint begins before an accepted decomposition when the input is a specification.
- Never implement before actual behavioral RED evidence.
- Generated tests or expected failure are not RED evidence.
- Never refactor before actual GREEN evidence.
- Never weaken an approved behavior assertion to obtain GREEN.
- Never silently add behavior not demanded by the accepted contract/tests.
- Never implement gold plating silently.
- Refactor is behavior-preserving.
- Quality closure requires observed evidence, not source inspection alone.

## Phase Ownership Is External

This skill defines the method, not who performs each phase.

Requirements, planning, execution, challenge, validation, and presentation may be performed by different actors. This methodology deliberately leaves those assignments unspecified.

## Gold Plating

When implementation reveals useful work not required by the accepted behavior:

1. suppress it from GREEN;
2. record the concrete item and why it is outside scope;
3. surface it separately as possible future work.

## Completion

The doctrine closes only when:

- every required phase occurred in order;
- RED and GREEN are backed by actual distinct execution evidence;
- behavior-preserving refactors retained GREEN;
- applicable quality evidence exists;
- every MVP tier closed at its quality gate, in order;
- every accepted-scope chunk is closed or explicitly deferred with visible rationale;
- an independent closure judgment accepts the evidence.

Documentation or decision/law records are not automatic extra phases unless the accepted delivery contract explicitly requires them.
