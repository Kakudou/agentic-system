# Evidence Gates

The doctrine distinguishes authored artifacts from observed execution evidence.

## Decomposition Gate

When the input is a specification, an accepted decomposition precedes the sprint.

Valid decomposition evidence contains:

- a decomposition record: chunks as PR-sized work items in build-dependency order, with MVP tier assignments;
- explicit acceptance: the record was previewed and approved, not merely drafted;
- derivation from accepted criteria: the spec or design document when present, plus the Phase 1 and Phase 2 outputs.

Not accepted:

- an unpreviewed or unapproved decomposition;
- a decomposition derived from criteria that were never accepted;
- per-chunk approval gates standing in for the tier's acceptance.

Gate order: accepted decomposition, then RED.

## RED Gate

Valid RED evidence contains:

- exact test command/target;
- actual run result;
- failing behavior identity;
- failure reason showing the accepted behavior is not yet satisfied.

Not RED:

- generated test source;
- "this should fail";
- unrelated import/collection failure;
- a stale run from before the current test change.

## GREEN Gate

Valid GREEN evidence contains:

- exact test command/target;
- actual run result after implementation;
- passing identity of the previously RED behavior;
- no weakening/removal of the accepted assertion.

Not GREEN:

- source inspection;
- expected success;
- stale previous run;
- skipping the failing test.

## Refactor Gate

Each atomic refactor must be followed by focused GREEN evidence before another refactor begins.

If preservation fails, repair or revert that refactor before proceeding.

## Consolidation Gate

The sprint-scope consolidation pass is behavior-preserving, and the full test suite must be GREEN before the tier gate begins.

If the pass breaks preservation, repair or revert its changes before the tier gate.

## Quality Gate

Quality closure requires observed evidence from applicable repository checks and an independent judgment against the accepted bar.

Missing capability or unavailable tooling is reported as unavailable evidence, never as a pass.
