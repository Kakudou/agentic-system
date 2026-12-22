# Worked Example

One master chunking file rendered at the locked master-file depth, in neutral vocabulary. This example locks the shape, not the content.

---

````markdown
# Chunking: Thumbnail Pipeline Service

| | |
| --- | --- |
| Requirement | Thumbnail Pipeline Service |
| Status | draft — agent-prepared |
| Date | 2026-12-18 |
| Source | owner-supplied specification |

## TL;DR

A queue-backed worker consumes image-manifest jobs, generates thumbnails through an object-storage adapter, and records per-job state in a relational store with a document column. Three chunks: worker skeleton (core), storage adapter (core), state persistence (second tier).

## Technical Constraints & Requirements

- Every job completes idempotently: reprocessing a manifest never duplicates artifacts.
- State schema for the job store — UNVERIFIED: the spec does not name the column type.
- Retention policy for orphaned artifacts — [uncertain]: spec silent; drafting default stated below.

## Dependency Graph

```mermaid
graph TD
  EXT1([Message queue — external system]):::external
  EXT2([Object store — external system]):::external
  EXT3([Schema registry — external system]):::external
  CHK001["CHK.001 Worker skeleton"]:::tier1
  CHK002["CHK.002 Storage adapter"]:::tier1
  CHK003["CHK.003 Job state persistence"]:::tier2
  EXT1 --> CHK001
  CHK001 --> CHK002
  CHK002 --> CHK003
  CHK001 --> CHK003
  CHK003 -.->|blocked| EXT3
  classDef tier1 fill:#c8e6c9,stroke:#2e7d32
  classDef tier2 fill:#ffe0b2,stroke:#ef6c00
  classDef external fill:#e3f2fd,stroke:#1565c0
```

## Shared Types

```text
JobMessage { job_id: string, manifest_uri: string, retry_count: int }
```

## Chunks

### Tier 1 — Core Path

#### CHK.001 — Queue-backed worker skeleton

##### Goal

Consume job messages from the queue, run the handler pipeline, and acknowledge completion or schedule a retry.

##### PR Target

PR 1 — core worker loop.

##### Technical Scope

**Included:** consumer loop, handler dispatch, retry scheduling, shutdown handling.

**Excluded:** thumbnail generation, state persistence, storage adapters.

**Enablers:** CHK.002 and CHK.003 plug into the handler pipeline.

**Blockers:** none.

##### Contracts

**Input:** `JobMessage` from the message queue (external system).

**Output:** handler result; acknowledgment or retry record.

##### Acceptance Criteria

- A published `JobMessage` is consumed and handed to the handler within one poll cycle.
- A failing handler schedules exactly one retry; an exhausted retry acknowledges with a failure state.
- Shutdown drains in-flight jobs before exit.

##### DUSTER

Assumption: one developer with domain familiarity.

| Axis | Staff estimation | Referent estimation | Team estimation |
| --- | --- | --- | --- |
| D — Development Complexity | 2 | | |
| U — Uncertainty | 1 | | |
| S — Scope | 2 | | |
| T — Test Complexity | 2 | | |
| E — Effort | 1 | | |
| R — Risk | 1 | | |
| | | | |
| Score | 9 | | |
| T-Shirt | M | | |
| Dev-Days | 3 | | |

##### Done Checklist

- Consumer loop covered by an integration test against a local queue double.
- Retry exhaustion path observed once in the test run.
- Graceful shutdown verified with an in-flight job.

### Tier 2 — Feature Tier

#### CHK.002 — Object-storage adapter

*(follows the same per-chunk section anatomy: Goal, PR Target, Technical Scope, Contracts, Acceptance Criteria, DUSTER, Done Checklist.)*

#### CHK.003 — Job state persistence

*(follows the same per-chunk section anatomy; BLOCKED on the schema registry until the state column shape resolves — see Open Decisions.)*

## Summary

Three chunks in two tiers. The core path lands the worker skeleton and the storage adapter; state persistence follows once the state schema resolves.

## Open Decisions

- OPEN: State column shape for the job store — drafting default: a document column in the relational store.
- OPEN: Retention policy for orphaned artifacts — drafting default: keep the last write per manifest.
````
