# Master File Anatomy

Read before drafting. This reference defines the single deliverable: its anatomy, its output contract, and the pre-delivery verification checklist.

The file renders at the master-file depth locked in this reference. The worked example (`assets/worked-example.md`) shows one section rendered at that depth in neutral vocabulary.

## Master Wrapper Anatomy

The master file is one self-contained `.md` — "all in one". Its wrapper carries, in order:

1. **H1 title**: `# Chunking: <subject>`.
2. **Metadata table**: Requirement / Status — draft, agent-prepared / Date / Source. The Status column records that the file is an agent proposal, including the DUSTER Staff column.
3. **TL;DR** paragraph: the whole in a few sentences.
4. **Technical Constraints & Requirements**: red lines, hard constraints, and requirements. Each unverifiable item carries an `UNVERIFIED` label where applicable.
5. **Dependency graph**: a mermaid diagram of the build order. `CHK.NNN` entries are colored by MVP tier; `BLOCKED` and conditional dependencies render dashed; external systems are visually distinguishable from chunks; styling uses `classDef` declarations. Refer to graph elements as entries, elements, or external systems, and to periodic or scheduled work as a scheduled trigger rather than naming a scheduling technology.
6. **Shared Types**: types, contracts, and structures more than one chunk consumes.
7. **Summary**: the closing summary of the decomposition.
8. **Open Decisions**: `OPEN` entries with drafting defaults — detail below.

## Per-Chunk Sections

One `CHK.NNN` section per build chunk. Per-chunk sections sit at H4, their body anatomy sections at H5. When MVP tiers are proposed, the chunk region groups chunks under tier labels at H3; otherwise chunks follow directly in build-dependency order. The worked example and the skeleton follow these depths.

Body anatomy — the locked anatomy governs:

- **Goal** — what the chunk delivers.
- **PR Target** — the pull request or delivery unit the chunk lands in.
- **Technical Scope** — Included / Excluded / Enablers / Blockers.
- **Contracts** — Input / Output.
- **Acceptance Criteria** — binary where possible.
- **DUSTER table** — see below.
- **Done Checklist** — the observable completion signals for the chunk.

## DUSTER Table

| Axis | Staff estimation | Referent estimation | Team estimation |
| --- | --- | --- | --- |
| D — Development Complexity | | | |
| U — Uncertainty | | | |
| S — Scope | | | |
| T — Test Complexity | | | |
| E — Effort | | | |
| R — Risk | | | |
| | | | |
| Score | | | |
| T-Shirt | | | |
| Dev-Days | | | |

The Staff column is agent-proposed; Referent and Team stay empty. Estimation policy: [specification analysis](spec-analysis.md).

## Open Decisions

Each open decision renders as an `OPEN` entry with a drafting default. Unknowns and contradictions carry `OPEN`/`UNVERIFIED` flags — never a silent choice.

## Output Contract

- One master chunking file; the whole deliverable, self-contained.
- Anatomy, heading depths, and DUSTER table exactly as this reference locks them.
- Output location: the caller-specified path always wins. The default is a sibling `<spec-stem>_chunking.md` placed next to the specification.
- Dependency graph: `CHK.NNN` entries, MVP-tier colors, dashed `BLOCKED`/conditional edges, distinguishable external systems, `classDef` styling.
- Completion states in plain language: drafted-and-written; drafted-preview-only; blocked; failed by a verification item.

## Verification Checklist

Run before delivery. Do not report success if any item fails.

- Wrapper regions present, in order, at the locked depths.
- One `CHK.NNN` section per chunk; every section carries the full body anatomy.
- Chunk numbering contiguous (`CHK.001`, `CHK.002`, …) and dependency-graph entries consistent with the sections.
- DUSTER Staff column filled per chunk; Referent and Team empty.
- DUSTER estimation states the assumption "one developer with domain familiarity" once in the file; Staff T-shirt size and dev-days filled per chunk; Referent and Team stay empty.
- Every unverifiable claim carries `[uncertain]` or `OPEN`; every open decision carries a drafting default.
- Output path resolved: caller-specified wins, otherwise the default sibling file.
- Preview shown before any write; the file read back after the write.
