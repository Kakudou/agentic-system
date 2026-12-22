# Sprint Cycles

Read when sprint planning or a sprint cycle is in play. This reference answers how the seven phases cycle per MVP tier; [phases.md](phases.md) answers what the phases are.

## The Cycle

```text
accepted criteria — produced once per scope
      ↓
decomposition + tier selection — once per scope; amended, not re-run, mid-flight
      ↓
per sprint, one whole MVP tier:
      chunk 1: RED → GREEN → refactor
      chunk 2: RED → GREEN → refactor        (chunks in dependency order)
      …
      ↓
consolidation pass (sprint scope, behavior-preserving)
      ↓
quality closure at the tier gate
      ↓
next tier … or completion
```

Criteria and the decomposition are produced once per scope, not per sprint: Phases 1–3 run once and yield the accepted criteria and the accepted decomposition; each sprint thereafter runs one tier through Phases 4–6 per chunk, then the consolidation pass, then Phase 7 at tier scope.

## Feature and Sprint Mapping

- The decomposition record maps every chunk to its acceptance criteria and MVP tier.
- A sprint carries the spec's Feature; the sprint's scenario set is that tier's chunks' acceptance criteria.
- The mapping obeys the Phase 3 rules: the feature boundary is stable across sprints, the criteria are derived and never expanded, and no per-chunk Features or approval gates exist.

## Criteria-First Routing

- The input contract for sprint planning is the accepted criteria: the spec or design document when present, plus the Phase 1 and Phase 2 outputs.
- A bare idea is not a decomposition input; it routes through Phase 1 first.
- An already-accepted behavior contract is the unit: planning routes past re-derivation.
- A single-chunk specification still runs the cycle: its minimal decomposition record names one chunk and one tier.

## Mid-Flight Amendments

- When scenarios or traps are accepted mid-sprint, the decomposition record is amended before the next sprint begins: a new chunk, or re-tiered work.
- The amendment passes through the provider's preview-and-approval posture when a decomposition provider is installed; without one, the same preview-and-approval step is performed directly on the decomposition record.
- Accepted criteria are not re-run: the amendment adds or re-tiers work; it does not reopen the contract.

## Deferral and Completion

- Every accepted-scope chunk closes, or is explicitly deferred with visible rationale. Deferral mirrors the rejected-scenario rule: the work stays visible with its reason and is never silently dropped.
- The scope completes when all MVP tiers have closed in order, each at its quality gate.
- Per-sprint quality closure survives the tier cycle: every sprint closes with Phase 7 Quality at tier scope.
