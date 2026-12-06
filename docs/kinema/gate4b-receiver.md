# KINEMA Gate 4B Hub receiver

This increment registers `POST /api/kinema/v1/host` but does not enable either KINEMA manifest, provision a credential, or authorize a host run. The route accepts only canonical protocol-v1 envelopes, the dedicated `Kinema <credential-id>.<secret>` scheme, and at most 4 KiB of request bytes. It never falls back to a shared bearer credential.

The database stores salted scrypt verifier material, monotonic sequence and audit-chain heads, deterministic receipts, bounded digest/count evidence, and bounded decision audit rows. It does not store the plaintext credential, raw inventory content, `rootNonce`, unrestricted local paths, or request bodies. Exact retries return the stored receipt; conflicts, gaps, stale timestamps, disabled/revoked/expired credentials, and malformed receipts fail closed.

## Owner/admin lifecycle

The helper is intentionally separate from the web application and requires a migration-owner connection in `KINEMA_ADMIN_DATABASE_URL`, an exact `KINEMA_EXPECTED_DATABASE`, and the explicit `--confirm-owner-authorized-kinema-admin` flag. Provisioning reads `KINEMA_BRIDGE_CREDENTIAL`, `KINEMA_HOST_INSTANCE_ID`, and `KINEMA_CREDENTIAL_EXPIRES_AT` only from the environment. It emits IDs and state only—never the secret, salt, hash, database URL, or auth header.

```text
node scripts/admin/manage-kinema-bridge.mjs provision --confirm-owner-authorized-kinema-admin
node scripts/admin/manage-kinema-bridge.mjs enable    --confirm-owner-authorized-kinema-admin
node scripts/admin/manage-kinema-bridge.mjs pause     --confirm-owner-authorized-kinema-admin
node scripts/admin/manage-kinema-bridge.mjs kill      --confirm-owner-authorized-kinema-admin
node scripts/admin/manage-kinema-bridge.mjs revoke    --confirm-owner-authorized-kinema-admin
```

Provisioning always creates the credential disabled and leaves the shared control row killed. Enabling is a separate owner action. `kill` disables the credential and trips the shared control; `revoke` permanently timestamps and disables that credential. All actions are transactional and append bounded audit evidence. Do not place credential values in command arguments, files, chat, logs, or shell history.
