#!/usr/bin/env node
import { randomBytes, scryptSync } from 'node:crypto';
import postgres from 'postgres';

const ACTIONS = new Set(['provision', 'enable', 'pause', 'kill', 'revoke']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CREDENTIAL = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

function fail(message) {
  throw new Error(`KINEMA admin refused: ${message}`);
}

function required(name) {
  const value = process.env[name];
  if (!value) fail(`${name} is required`);
  return value;
}

function parseCredential() {
  const value = required('KINEMA_BRIDGE_CREDENTIAL');
  const match = CREDENTIAL.exec(value);
  if (!match || !UUID.test(match[1])) fail('KINEMA_BRIDGE_CREDENTIAL has an invalid format');
  return { id: match[1].toLowerCase(), secret: match[2] };
}

async function main() {
  const [action, confirmation, ...extra] = process.argv.slice(2);
  if (!ACTIONS.has(action) || confirmation !== '--confirm-owner-authorized-kinema-admin' || extra.length !== 0) {
    fail('usage: manage-kinema-bridge.mjs <provision|enable|pause|kill|revoke> --confirm-owner-authorized-kinema-admin');
  }
  if (process.argv.some((value) => value.includes('Kinema ') || CREDENTIAL.test(value))) {
    fail('credentials must never be passed in process arguments');
  }
  const connection = required('KINEMA_ADMIN_DATABASE_URL');
  const expectedDatabase = required('KINEMA_EXPECTED_DATABASE');
  const sql = postgres(connection, { max: 1, prepare: false, connect_timeout: 10, idle_timeout: 5 });
  try {
    const [identity] = await sql`select current_database() as database, current_user as role`;
    if (!identity || identity.database !== expectedDatabase) fail('connected database does not match KINEMA_EXPECTED_DATABASE');

    const bridgeId = 'kinema-local-v1';
    const workspaceKey = 'cosmic-core';
    if (action === 'provision') {
      const credential = parseCredential();
      const hostInstanceId = required('KINEMA_HOST_INSTANCE_ID');
      if (!UUID.test(hostInstanceId)) fail('KINEMA_HOST_INSTANCE_ID is invalid');
      const expiresAt = new Date(required('KINEMA_CREDENTIAL_EXPIRES_AT'));
      if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) fail('credential expiry must be a future timestamp');
      const salt = randomBytes(16);
      const hash = scryptSync(credential.secret, salt, 64);
      await sql.begin(async (tx) => {
        await tx`
          insert into kinema_bridge_controls (bridge_id, workspace_key, state, control_version, reason_code)
          values (${bridgeId}, ${workspaceKey}, 'killed', 1, 'not_authorized')
          on conflict (bridge_id, workspace_key) do nothing
        `;
        const inserted = await tx`
          insert into kinema_bridge_credentials
            (id, bridge_id, workspace_key, host_instance_id, secret_hash, secret_salt, enabled, expires_at)
          values
            (${credential.id}::uuid, ${bridgeId}, ${workspaceKey}, ${hostInstanceId}::uuid,
             ${hash.toString('hex')}, ${salt.toString('hex')}, false, ${expiresAt.toISOString()}::timestamptz)
          on conflict do nothing
          returning id
        `;
        if (inserted.length !== 1) fail('credential or host identity already exists');
        await tx`
          insert into kinema_bridge_audit_logs
            (occurred_at, credential_id, auth_outcome, sequence_outcome, disposition, reason_code)
          values (now(), ${credential.id}::uuid, 'not_attempted', 'not_attempted', 'stop', 'admin_provisioned_disabled')
        `;
      });
      credential.secret = '';
      hash.fill(0);
      salt.fill(0);
      process.stdout.write(`${JSON.stringify({ ok: true, action, bridgeId, workspaceKey, credentialId: credential.id, state: 'killed', enabled: false })}\n`);
      return;
    }

    const credentialId = required('KINEMA_CREDENTIAL_ID').toLowerCase();
    if (!UUID.test(credentialId)) fail('KINEMA_CREDENTIAL_ID is invalid');
    await sql.begin(async (tx) => {
      const existing = await tx`
        select id from kinema_bridge_credentials
         where id = ${credentialId}::uuid and bridge_id = ${bridgeId} and workspace_key = ${workspaceKey}
         for update
      `;
      if (existing.length !== 1) fail('credential was not found in the fixed KINEMA scope');
      if (action === 'revoke') {
        const changed = await tx`
          update kinema_bridge_credentials set revoked_at = now(), enabled = false, updated_at = now()
           where id = ${credentialId}::uuid and revoked_at is null returning id
        `;
        if (changed.length !== 1) fail('credential was not found or was already revoked');
      } else {
        const state = action === 'enable' ? 'active' : action === 'pause' ? 'paused' : 'killed';
        const reason = action === 'enable' ? 'owner_enabled' : action === 'pause' ? 'owner_pause' : 'kill_switch';
        const changed = await tx`
          update kinema_bridge_controls
             set state = ${state}, reason_code = ${reason}, control_version = control_version + 1, updated_at = now()
           where bridge_id = ${bridgeId} and workspace_key = ${workspaceKey}
           returning control_version
        `;
        if (changed.length !== 1) fail('KINEMA control row is missing');
        if (action === 'enable') {
          const enabled = await tx`
            update kinema_bridge_credentials set enabled = true, updated_at = now()
             where id = ${credentialId}::uuid and revoked_at is null and expires_at > now() returning id
          `;
          if (enabled.length !== 1) fail('credential cannot be enabled');
        } else if (action === 'kill') {
          await tx`update kinema_bridge_credentials set enabled = false, updated_at = now() where id = ${credentialId}::uuid`;
        }
      }
      await tx`
        insert into kinema_bridge_audit_logs
          (occurred_at, credential_id, auth_outcome, sequence_outcome, disposition, reason_code)
        values
          (now(), ${credentialId}::uuid, 'not_attempted', 'not_attempted',
           ${action === 'enable' ? 'idle' : action === 'pause' ? 'pause' : 'stop'}, ${`admin_${action}`})
      `;
    });
    process.stdout.write(`${JSON.stringify({ ok: true, action, bridgeId, workspaceKey, credentialId })}\n`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : 'unknown failure';
  console.error(message.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[database-url-redacted]'));
  process.exitCode = 1;
});
