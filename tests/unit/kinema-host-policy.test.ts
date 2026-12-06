import { describe, expect, it } from 'vitest';

import manifest from '../../config/kinema/windows-host-transport.manifest.json';

describe('KINEMA Windows host transport manifest', () => {
  it('is repository-only, unregistered, unscheduled, and outbound-only', () => {
    expect(manifest).toMatchObject({
      mode: 'repository-contract-only',
      enabled: false,
      hubReceiverRegistered: false,
      hostServiceRegistered: false,
      transport: {
        direction: 'outbound-only',
        scheme: 'https',
        pollingEnabled: false,
        reportingEnabled: false,
        inboundListenerCount: 0,
      },
      standingWork: { enabled: false, scheduleId: null },
    });
  });

  it('forbids shared auth, privileged identity, interactive profiles, writes, and process launch', () => {
    expect(manifest.authentication).toMatchObject({
      dedicatedCredentialRequired: true,
      sharedCredentialFallback: false,
      credentialProvisioned: false,
      killSwitchDefault: true,
      pauseDefault: true,
    });
    expect(manifest.serviceIdentity).toMatchObject({
      installed: false,
      localSystemForbidden: true,
      interactiveProfileForbidden: true,
      interactiveLogonForbidden: true,
    });
    expect(Object.values(manifest.capabilities).every((value) => value === false)).toBe(true);
    expect(manifest.update).toMatchObject({ automatic: false, ownerApprovalRequired: true, rollbackRequired: true });
  });
});
