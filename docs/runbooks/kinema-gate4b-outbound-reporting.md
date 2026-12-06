# KINEMA Gate 4B outbound inventory reporting

Repository contract only. Merging this code does not authorize a Gate 4B run, enable either KINEMA manifest, register a Hub route, provision a credential, or permit access to a real KINEMA root.

## One-shot contract

The foreground runner performs exactly one control poll and, only when the Hub returns `idle`, one bounded inventory collection and report. It has no scheduler, service registration, inbound listener, background loop, write capability, or automatic retry. An ambiguous pending report remains in the disposable journal and the pass stops fail-closed. The domain contract supports one explicitly requested replay for isolated tests or a separately approved caller; that replay reuses the exact persisted envelope, request ID, sequence, timestamp, and body, and never retries again.

The report uses Gate 4A's canonical 4 KiB contract. It contains root/inventory/report SHA-256 values and change counts/hashes, never raw file bytes, relative paths, `rootNonce`, local absolute paths, or credentials. The bounded JSON result includes capped duration, deterministic added/modified/removed/unchanged counts, bounded receipt-validation status, `writesAttempted: 0`, `rawContentLogged: false`, and `secretsLogged: false`.

## Authentication and transport

- The dedicated credential is read only from `KINEMA_BRIDGE_CREDENTIAL` at runtime as `<credential-id>.<32-byte-base64url-secret>`.
- The credential is never accepted as a command-line argument, written to the journal, or included in output.
- Live destinations must be credential-free HTTPS URLs at `/api/kinema/v1/host`. HTTP is available only to tests that explicitly opt into a literal `127.0.0.1` or `::1` receiver while `NODE_ENV=test`.
- Requests have a 15-second timeout and responses are capped at 32 KiB. Redirects are not followed. Invalid TLS, timeout, response-cap, receipt-schema, binding, authentication, sequence, or status outcomes fail closed.

## State and controls

Pending envelopes, accepted sequence, last receipt ID, and bounded failure count use the existing append-only disposable journal. For a future approved Windows execution, the journal is created only as `%TEMP%\kinema-rehearsal-<UUID>\state` after `%TEMP%` resolves to a normal `C:\` directory. It is removed in `finally`; no state is written to the observed root.

Pause and kill-switch controls are checked before inventory collection. A pause or stop response causes no inventory read or report attempt. The Hub receiver also refuses a report if control changes after the poll, before sequence acceptance, so the report sequence does not advance and the client does not retry.

## Current stop boundary

The checked-in PowerShell entrypoint and TypeScript runner require explicit confirmation flags, but they must not be invoked against a real root or live Hub until a separate owner approval defines the exact endpoint, dedicated credential, host instance ID, contract hash, root bindings, evidence capture, and teardown procedure. Both KINEMA manifests remain `OFF`.
