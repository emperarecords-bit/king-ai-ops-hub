import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync('drizzle/0091_smiling_daimon_hellstrom.sql', 'utf8');
const rls = readFileSync('src/db/rls.sql', 'utf8');

describe('KINEMA Gate 4B receiver migration posture', () => {
  it('adds only hashed credentials, default-killed controls, bounded receipts, and bounded audits', () => {
    expect(migration).toContain('CREATE TABLE "kinema_bridge_credentials"');
    expect(migration).toContain('"secret_hash" text NOT NULL');
    expect(migration).toContain('"secret_salt" text NOT NULL');
    expect(migration).not.toMatch(/plaintext|raw_secret|credential_secret/);
    expect(migration).toContain('"state" text DEFAULT \'killed\' NOT NULL');
    expect(migration).toContain('kinema_bridge_receipts_request_uq');
    expect(migration).toContain('kinema_bridge_receipts_sequence_uq');
    expect(migration).toContain('kinema_bridge_receipts_evidence_size_ck');
    expect(migration).toContain('kinema_bridge_receipts_response_size_ck');
  });

  it('revokes direct app access and exposes only fixed lookup, claim, and audit functions', () => {
    expect(rls).toContain('revoke all on kinema_bridge_credentials, kinema_bridge_controls');
    expect(rls).toContain('grant select, update on kinema_bridge_controls to kinema_bridge_gateway');
    expect(rls).toContain('app.lookup_kinema_bridge_credential');
    expect(rls).toContain('app.accept_kinema_bridge_request');
    expect(rls).toContain('app.append_kinema_bridge_audit');
    expect(rls).toContain("v_control_state <> 'active'");
    expect(rls).toContain("p_sequence_outcome = 'replayed'");
    expect(rls).toContain("'sequence_gap'::text");
    expect(rls).toContain("'sequence_replay'::text");
    expect(rls).toContain("'audit_chain_conflict'::text");
  });

  it('leaves both KINEMA manifests OFF', () => {
    const host = JSON.parse(readFileSync('config/kinema/windows-host-transport.manifest.json', 'utf8')) as Record<string, unknown>;
    const bridge = JSON.parse(readFileSync('config/kinema/bridge.manifest.json', 'utf8')) as Record<string, unknown>;
    expect(host.enabled).toBe(false);
    expect(bridge.enabled).toBe(false);
  });
});
