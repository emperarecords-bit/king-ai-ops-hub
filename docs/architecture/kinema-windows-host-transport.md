# ADR: outbound-only KINEMA Windows host transport

**Status:** Proposed; repository contract implemented, no live receiver or host service registered
**Date:** 2026-12-06
**Decider:** Owner approval is required before any disposable host rehearsal

## Context and non-negotiable boundary

The Hub needs a future way to exchange bounded KINEMA control and evidence messages with an owner-controlled Windows machine. The machine must not expose an inbound socket, accept a shared Hub credential, launch Blender, or grant the Hub general filesystem access. This increment therefore supplies pure protocol code, an injected outbound client, an in-memory receiver/store, an OFF manifest, and tests only. It does not add an API route, database schema, network adapter, Windows binary, service, task, installer, credential, schedule, or live capability.

The transport contract is fixed to the `cosmic-core` workspace and `kinema-local-v1` bridge. Every capability remains false. An authenticated poll can only receive `idle`, `pause`, `stop`, or `upgrade_required` plus an empty jobs list.

## Decision

Use one outbound HTTPS `POST /api/kinema/v1/host` exchange for polling and bounded audit reporting. The future Windows host initiates every connection. There is no host listener, callback URL, SMB share, remote PowerShell, WinRM, webhook, port-forward, or Hub-initiated connection.

The repository implementation has no default HTTP adapter. A future host package must inject the HTTPS transport and a Windows-only credential/state adapter. Tests inject memory-only endpoints. The Hub-side receiver is a domain object rather than a registered Next.js route, and its store is memory-only; adding a route and durable storage is a separate reviewed increment.

### Authentication and replay control

- A dedicated 32-byte random secret is issued once as `<credential UUID>.<base64url secret>` and is accepted only with the `Kinema` authorization scheme. `Bearer`, cookies, user sessions, and shared integration tokens never fall back into this path.
- The host stores the secret as a Windows Credential Manager generic credential protected by DPAPI and ACLed to the dedicated service identity. The secret is never a command-line argument, config file, environment variable, event-log value, crash-dump field, or audit field. Direct DPAPI-file storage is not the first implementation; if later required, its ACL, entropy, rotation, and deletion behavior need a separate review.
- The Hub stores only a random scrypt salt and scrypt hash. Lookup uses the public credential UUID; comparison is constant-time. The record binds the exact bridge, workspace, and host-instance UUID and carries expiry, revocation, enablement, owner pause, kill-switch, and monotonic control version.
- Every request contains a credential ID, host-instance ID, UUID request ID, canonical UTC timestamp, and positive monotonic sequence. The future durable store must atomically lock the credential, validate sequence and host audit head, insert the receipt, and advance both heads in one transaction.
- An identical retry of the same request ID, sequence, and request hash returns the original receipt. Reusing an ID with different bytes, replaying an older sequence, skipping a sequence, breaking the audit chain, or sending a stale timestamp fails closed. The host persists the exact pending envelope before sending and reuses it after ambiguous network failure.
- JSON schemas reject unknown fields. Requests are capped at 64 KiB, responses at 32 KiB, and audit batches at 32 events. Authorization values and bodies are never copied to Hub audit records.

### Kill switch, pause, and compatibility

Gate order is authentication → expiry/revocation → freshness → atomic sequence claim → control response. Revocation denies authentication. Disabled or kill-switched credentials receive a deterministic `stop`; paused credentials receive `pause`. All responses still carry false capabilities and an empty job list. A host version outside the owner-pinned minimum/maximum range receives `upgrade_required` and must stop productive work.

The host treats malformed, oversized, unbound, authentication, sequence, and compatibility failures as fail-closed. Only network errors, HTTP 429, and HTTP 5xx are retryable. Retries reuse the pending envelope and apply bounded exponential backoff with jitter from 500 ms initially to a five-minute maximum. This client performs one exchange per explicit call and never installs its own timer or scheduler.

## Service identity specification

The future Windows service must run as a dedicated virtual service account or owner-managed gMSA with these constraints:

1. `LocalSystem`, `LocalService`, `NetworkService`, administrator accounts, and the owner's interactive account are forbidden.
2. Deny local and Remote Desktop interactive logon. Do not load or inspect an interactive user's profile, mapped drives, Credential Manager vault, browser state, SSH keys, cloud CLIs, or environment.
3. Grant `Log on as a service`, read/execute on the pinned host package, write only to a bounded service-state/audit directory, and access only its own Credential Manager entry. No SeDebug, SeImpersonate, backup, restore, driver-load, or token-creation privileges.
4. Windows Firewall permits outbound TCP 443 only to the owner-approved Hub hostname. No inbound rule is created. Proxy use is explicit and owner-pinned; system/user proxy inheritance is forbidden.
5. KINEMA-root access is not granted by this increment. A later rehearsal must use a disposable synthetic root and separately prove reparse, junction, ACL, hard-link, and containment policy before real-root access is considered.
6. Child-process creation is denied by policy. Blender, PowerShell, cmd, Python, ffmpeg, and helper launch remain outside this transport contract.

## Dual-side audit contract

The host maintains a DPAPI-protected, append-only local audit chain with monotonic audit sequence, event UUID, canonical timestamp, enumerated event type, subject hash, previous-entry hash, and entry hash. It records hashes and decisions only—never credentials, headers, payload bytes, filesystem contents, paths outside the later approved vocabulary, or personal data. Batches remain in the durable outbox until the Hub returns a bound receipt.

The Hub appends credential ID, host-instance ID, request ID, request hash, request sequence, auth outcome, sequence outcome, disposition, reason code, and receipt timestamp. It never stores the presented secret or authorization header in application/audit logs. Durable Hub tables, RLS, retention, and operator views are future schema work and must preserve tenant/workspace isolation.

## Deterministic update, disable, and rollback

There is no automatic update. A future update requires an owner-approved version and SHA-256, an Authenticode-valid package chained to the pinned publisher, protocol compatibility, clean repository evidence, and a disposable rehearsal.

1. Set Hub pause; confirm the host observes the new control version and has no in-flight request except a safely replayable pending envelope.
2. Stop the service with a bounded timeout. If it does not stop, keep the bridge kill switch tripped and investigate; never kill it while a write is ambiguous.
3. Snapshot only the signed prior package and non-secret state metadata. Never copy the raw credential into an update/rollback artifact.
4. Install side-by-side, verify signature/hash/version and service ACLs, then switch the image pointer. Do not change service identity, credential, endpoint, firewall, or capabilities in the same operation.
5. Start paused, perform one handshake, compare both audit streams, then require separate owner acceptance to unpause.
6. On failure, stop, restore the exact prior signed package and state-schema-compatible snapshot, start paused, verify handshake/audit, and remain paused. If the state schema cannot roll back losslessly, remain stopped for reconciliation.
7. Emergency disable is deterministic: trip the Hub kill switch, revoke the credential if compromise is suspected, disable (not delete) the service, preserve bounded audit/outbox evidence, and remove no credential or state until reconciliation is complete.

## Options considered

| Option | Assessment | Decision |
|---|---|---|
| Outbound HTTPS polling | Works through normal egress, no host listener, straightforward revocation/replay controls | Selected |
| Inbound webhook/agent listener | Opens the workstation to inbound reachability and expands firewall/TLS/service attack surface | Rejected |
| SMB/shared folder as transport | Couples authority to filesystem ACLs and exposes ambiguous polling/write semantics | Rejected |
| Message broker client | Strong delivery primitives but adds broker identity, infrastructure, and operational scope before one-host proof | Deferred |

## Consequences and remaining gates

This contract makes network direction, credentials, replay handling, pause/stop semantics, audit fields, and rollback behavior testable without touching Windows. It does not prove Windows Credential Manager behavior, firewall policy, service ACLs, durable database transactions, HTTPS certificate/pin policy, installer behavior, or real host operation.

Next gates remain separate:

1. Owner review and merge of this repository-only contract.
2. Repository increment for the unregistered Hub route and tenant-scoped durable credential/receipt/audit schema, still OFF and migration-reviewed.
3. Build a signed Windows host package and Credential Manager/state adapters in a disposable Windows environment.
4. Rehearse outbound-only handshake, revocation, pause, replay, update, rollback, and teardown against synthetic data with every capability false.
5. Request separate owner gates for read-only real-root access, write staging, scheduling, Blender/child process launch, and production use. None is implied by this ADR.
