# KINEMA local bridge preparation

**Status:** repository-only contract; no host adapter, filesystem access, schedule, or live capability
**Workspace:** `cosmic-core`
**Bridge:** `kinema-local-v1`

## Boundary

Cosmic Core renders on the owner's Windows hardware. The Hub must never render, launch Blender, inherit the owner's environment, or gain arbitrary access to the machine. Its future role is limited to preparing a complete per-shot handoff, staging exactly one JSON job under the approved KINEMA root, and observing bounded render evidence after the owner-controlled worker completes it.

The first increment adds only:

- an OFF-by-default manifest with no host path, credentials, schedule, or enabled capability;
- a pure canonical handoff contract;
- path, workspace, root-identity, source-hash, frame-range, dialogue, and output-policy validation; and
- adversarial unit tests that perform no filesystem or process operation.

It does **not** add a host service, local-folder link, executor registration, environment variable, database migration, scheduler registration, render invocation, file write, deployment, secret, or live workspace change.

The second repository-only increment adds an unregistered read-only adapter. It accepts an absolute fixture root and an owner-approved identity hash through constructor injection, verifies an exact `KINEMA_ROOT_IDENTITY.json` sentinel, rejects links/reparse boundaries and hard-linked files, enforces containment and bounded reads, and returns bytes plus SHA-256 evidence. Its tests use disposable temporary directories only. The manifest remains OFF and there is still no host transport or live configuration that can construct the adapter.

The third repository-only increment adds bounded, deterministic directory discovery plus completed-job observation. Discovery accepts only one top-level read prefix, caps files, depth, directory entries, per-file bytes, and total bytes, rejects links/special files/case collisions, detects directory mutation, and returns metadata and hashes rather than file contents. Completed-job observation requires the exact approved handoff SHA-256 after it moves to `jobs/completed/`, reads only explicitly named `reports/` and `output/` evidence, validates JSON reports, and produces an observation hash. Test-only hooks deterministically prove that directory mutation after enumeration and file mutation after the initial identity check both fail closed. These APIs remain unregistered and are tested only with disposable roots.

The fourth repository-only increment specifies the [outbound-only Windows host transport](./kinema-windows-host-transport.md). It adds strict protocol, receiver, credential, replay, pause/kill-switch, audit, compatibility, backoff, service-identity, update, and rollback contracts behind an OFF manifest. Both sides remain unregistered and use injected in-memory ports only; no host listener, API route, database storage, network adapter, credential, service, schedule, write, or process launch exists.

## Separation of authority

The future bridge must expose three independently gated capabilities:

1. **Index sources (read only).** Read allowlisted canonical documents and assets for hashing/indexing. It may not read user profiles, unrelated drives, credentials, hidden files, or arbitrary paths.
2. **Observe evidence (read only).** Observe `jobs/completed/`, shot reports, previews, audio, and final cuts. Observation never authorizes a retry or a new render.
3. **Stage one handoff (write).** Create one exact, payload-hash-bound JSON record under `jobs/pending/`. This is a later owner gate. It cannot edit blends, assets, scripts, reports, renders, completed jobs, or existing queue entries.

No capability includes process launch. The owner-controlled worker remains the only component that may invoke Blender, Python, PowerShell, ffmpeg, or Kokoro.

## Root and path contract

The real Windows path stays in owner-controlled local configuration and must not be stored in the repository or supplied by a model. The Hub binds actions to a separately approved root identity. Canonical manifest paths use `/`; only the host adapter may convert them to Windows paths after it proves:

- the configured root still has the approved identity;
- every component remains beneath that root;
- no symlink, junction, reparse point, mount, or case-fold collision changes the destination; and
- the requested path is within the capability's exact allowlist.

Read prefixes are `pilot/`, `assets/`, `reports/`, `output/`, and `jobs/completed/`. The only future write prefix is `jobs/pending/`, and the exact target must be `jobs/pending/<shot-id>.json`.

## Handoff contract

Every packet binds:

- contract and bridge versions;
- workspace key and approved root identity;
- canonical shot ID and exact queue target;
- previous working blend path and SHA-256;
- framing, lens, inclusive frame range, and duration;
- sorted, collision-unique asset paths;
- dialogue status and optional WAV path; and
- expected working-blend and provenance-report paths.

The canonical JSON and its SHA-256 are computed before any later confirmation. Any change requires a new packet and approval. A host adapter must use create-only semantics and refuse an existing target; it must never merge, replace, or retry an ambiguous stage automatically.

## Continuous-build fit

The repository already has standing-work scheduling. It can eventually prepare or review a shot, but it must not directly invoke this bridge. The safe loop is:

1. standing work asks the Production Coordinator for the next eligible packet;
2. continuity and pipeline review produce a canonical handoff preview;
3. one explicit owner confirmation authorizes a later bridge to stage that exact packet;
4. the owner-controlled worker renders on its own schedule;
5. the read-only observer ingests completion evidence and creates a QC task; and
6. failed or ambiguous evidence blocks. It never triggers an automatic rerender.

No schedule may be enabled until source indexing, output observation, owner acceptance, alerting, and a disposable rehearsal are proven separately.

## Next gates

1. Decide whether the KINEMA pipeline has a Git repository suitable for a workspace repository link.
2. Review and merge the outbound-only host transport contract; durable Hub storage/API registration remains a separate OFF-by-default repository gate.
3. Build a signed disposable Windows package and Windows Credential Manager/state adapters without real-root authority.
4. Rehearse the complete read-only loop before requesting any authority to access the real KINEMA root.
5. Treat real-root access, write staging, schedule enablement, process launch, and production use as separate owner gates.
