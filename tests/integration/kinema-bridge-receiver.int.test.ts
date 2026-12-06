import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';

const OWNER_URL = process.env.TEST_DATABASE_URL ?? '';
const enabled = OWNER_URL.length > 0;
const CREDENTIAL_ID = randomUUID();
const HOST_ID = randomUUID();
const REQUEST_ID = randomUUID();
const RECEIPT_ID = randomUUID();
const REQUEST_SHA = 'a'.repeat(64);
const NOW = '2026-12-06T12:00:00.000Z';

let owner: postgres.Sql;
let app: postgres.Sql;

function assertDisposable(url: string): URL {
  const parsed = new URL(url);
  const database = parsed.pathname.slice(1);
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) ||
      (!database.includes('_ci_') && !database.endsWith('_test'))) {
    throw new Error('KINEMA DB test refuses a non-disposable database');
  }
  return parsed;
}

function appUrl(ownerUrl: URL): string {
  const value = new URL(ownerUrl);
  value.username = 'app_server';
  value.password = process.env.APP_SERVER_PASSWORD ?? 'app_server_dev_only';
  return value.toString();
}

function response(sequence = 1) {
  return {
    protocolVersion: 1,
    bridgeId: 'kinema-local-v1',
    workspaceKey: 'cosmic-core',
    requestId: REQUEST_ID,
    receiptId: RECEIPT_ID,
    acceptedSequence: sequence,
    receivedAt: NOW,
    disposition: 'idle',
    reasonCode: 'capabilities_off',
    controlVersion: 2,
    minimumHostVersion: '1.0.0',
    maximumHostVersion: '1.0.0',
    pollAfterMs: 30_000,
    capabilities: {
      indexSources: false,
      observeCompletedJobs: false,
      ingestRenderEvidence: false,
      stageHandoffs: false,
      launchProcesses: false,
      launchBlender: false,
    },
    jobs: [],
    receiptSha256: 'b'.repeat(64),
  };
}

beforeAll(async () => {
  if (!enabled) return;
  const parsed = assertDisposable(OWNER_URL);
  owner = postgres(parsed.toString(), { max: 1, prepare: false });
  app = postgres(appUrl(parsed), { max: 1, prepare: false });
  await owner`
    insert into kinema_bridge_controls (bridge_id, workspace_key, state, control_version, reason_code)
    values ('kinema-local-v1', 'cosmic-core', 'active', 2, 'owner_enabled')
    on conflict (bridge_id, workspace_key) do update
      set state = 'active', control_version = 2, reason_code = 'owner_enabled', updated_at = now()
  `;
  await owner`
    insert into kinema_bridge_credentials
      (id, bridge_id, workspace_key, host_instance_id, secret_hash, secret_salt, enabled, expires_at)
    values
      (${CREDENTIAL_ID}, 'kinema-local-v1', 'cosmic-core', ${HOST_ID}, ${'c'.repeat(128)}, ${'d'.repeat(32)}, true, now() + interval '1 day')
  `;
});

afterAll(async () => {
  if (!enabled) return;
  await owner`delete from kinema_bridge_audit_logs where credential_id = ${CREDENTIAL_ID}`;
  await owner`delete from kinema_bridge_receipts where credential_id = ${CREDENTIAL_ID}`;
  await owner`delete from kinema_bridge_credentials where id = ${CREDENTIAL_ID}`;
  await owner`delete from kinema_bridge_controls where bridge_id = 'kinema-local-v1' and workspace_key = 'cosmic-core'`;
  await app.end({ timeout: 5 });
  await owner.end({ timeout: 5 });
});

describe.skipIf(!enabled)('KINEMA Gate 4B PostgreSQL receiver boundary', () => {
  it('denies app_server direct table access but permits the bounded lookup function', async () => {
    await expect(app`select secret_hash from kinema_bridge_credentials`).rejects.toThrow(/permission denied/i);
    const rows = await app`select * from app.lookup_kinema_bridge_credential(${CREDENTIAL_ID}::uuid)`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      credential_id: CREDENTIAL_ID,
      bridge_id: 'kinema-local-v1',
      workspace_key: 'cosmic-core',
      host_instance_id: HOST_ID,
      enabled: true,
      paused: false,
      kill_switch_tripped: false,
      control_version: 2,
    });
  });

  it('claims one sequence transactionally, replays its receipt, and rejects conflicts and gaps', async () => {
    const receipt = response();
    const accepted = await app`
      select * from app.accept_kinema_bridge_request(
        ${CREDENTIAL_ID}::uuid, ${REQUEST_ID}::uuid, 1::bigint, ${REQUEST_SHA}, 'poll', 2,
        null::bigint, null::text, null::bigint, null::text, '{}'::jsonb, ${JSON.stringify(receipt)}::text::jsonb)
    `;
    expect(accepted[0]).toMatchObject({ outcome: 'accepted', reason_code: null });
    const replayed = await app`
      select * from app.accept_kinema_bridge_request(
        ${CREDENTIAL_ID}::uuid, ${REQUEST_ID}::uuid, 1::bigint, ${REQUEST_SHA}, 'poll', 2,
        null::bigint, null::text, null::bigint, null::text, '{}'::jsonb, ${JSON.stringify(receipt)}::text::jsonb)
    `;
    expect(replayed[0]).toMatchObject({ outcome: 'replayed', stored_response: receipt });
    const conflict = await app`
      select * from app.accept_kinema_bridge_request(
        ${CREDENTIAL_ID}::uuid, ${REQUEST_ID}::uuid, 1::bigint, ${'e'.repeat(64)}, 'poll', 2,
        null::bigint, null::text, null::bigint, null::text, '{}'::jsonb, ${JSON.stringify(receipt)}::text::jsonb)
    `;
    expect(conflict[0]).toMatchObject({ outcome: 'rejected', reason_code: 'request_conflict' });
    const gap = await app`
      select * from app.accept_kinema_bridge_request(
        ${CREDENTIAL_ID}::uuid, ${randomUUID()}::uuid, 3::bigint, ${'f'.repeat(64)}, 'poll', 2,
        null::bigint, null::text, null::bigint, null::text, '{}'::jsonb, ${JSON.stringify({ ...receipt, requestId: randomUUID(), receiptId: randomUUID(), acceptedSequence: 3 })}::text::jsonb)
    `;
    expect(gap[0]).toMatchObject({ outcome: 'rejected', reason_code: 'sequence_gap' });
    const stored = await owner`select count(*)::int as count from kinema_bridge_receipts where credential_id = ${CREDENTIAL_ID}`;
    expect(stored[0]?.count).toBe(1);
  });

  it('deduplicates replay audit and refuses a claim after pause/control-version change', async () => {
    await app`select app.append_kinema_bridge_audit(${NOW}::timestamptz, ${CREDENTIAL_ID}::uuid, ${HOST_ID}::uuid,
      ${REQUEST_ID}::uuid, 1::bigint, ${REQUEST_SHA}, 'accepted', 'accepted', 'idle', 'capabilities_off')`;
    await app`select app.append_kinema_bridge_audit(${NOW}::timestamptz, ${CREDENTIAL_ID}::uuid, ${HOST_ID}::uuid,
      ${REQUEST_ID}::uuid, 1::bigint, ${REQUEST_SHA}, 'accepted', 'replayed', 'idle', 'capabilities_off')`;
    const audit = await owner`select count(*)::int as count from kinema_bridge_audit_logs where credential_id = ${CREDENTIAL_ID}`;
    expect(audit[0]?.count).toBe(1);

    await owner`update kinema_bridge_controls set state = 'paused', control_version = 3, reason_code = 'owner_pause'
      where bridge_id = 'kinema-local-v1' and workspace_key = 'cosmic-core'`;
    const blocked = await app`
      select * from app.accept_kinema_bridge_request(
        ${CREDENTIAL_ID}::uuid, ${randomUUID()}::uuid, 2::bigint, ${'1'.repeat(64)}, 'inventory_report', 2,
        null::bigint, null::text, null::bigint, null::text, '{}'::jsonb, ${JSON.stringify({ ...response(2), requestId: randomUUID(), receiptId: randomUUID(), acceptedSequence: 2 })}::text::jsonb)
    `;
    expect(blocked[0]).toMatchObject({ outcome: 'rejected', reason_code: 'control_changed' });
    const head = await owner`select last_sequence from kinema_bridge_credentials where id = ${CREDENTIAL_ID}`;
    expect(Number(head[0]?.last_sequence)).toBe(1);
  });
});
