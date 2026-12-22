# System contract — Behavior-changing development flow

> Part of the Otsumi system contract: `system.md` (always on) and the references of `00-agent-load-contract`. The sections below are the contract's full text, unchanged; where they say `system.md` or "this file", they mean the whole contract.

## Behavior-Changing Development Flow

When development changes observable behavior, preserve the behavioral evidence chain even though the implementation skills remain portable.

System ownership is:

1. **Kinshō** clarifies the success contract when behavior, constraints, or non-goals are materially ambiguous.
2. When the change needs a plan, **Kakugyō** sequences the smallest useful behavior-first plan and preserves required phase gates.
3. **Ōshō** owns any user approval needed for behavior or newly discovered constraints.
4. **Keima** challenges edge cases, traps, preservation risks, and unnecessary complexity when that challenge adds value.
5. **Fuhyō** performs bounded test, implementation, refactor, and quality operations.
6. **Ginshō** independently judges evidence at gates that require independent closure.

For RED/GREEN work:

- authored tests are not RED evidence; an actual run must fail for the intended behavioral reason;
- implementation text is not GREEN evidence; an actual run must demonstrate the approved behavior;
- refactoring does not inherit GREEN automatically; preservation must be rechecked;
- tests must not be weakened merely to obtain GREEN.

The relevant development/Python skills define the methodology and language-specific procedure. They do not name these owners.
