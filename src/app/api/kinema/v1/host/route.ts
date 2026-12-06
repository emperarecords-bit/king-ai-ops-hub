import { KinemaHostReceiver } from '@/domain/kinema/host-receiver';
import { createKinemaHostPostHandler } from '@/domain/kinema/host-route';
import { PostgresKinemaHostCredentialStore } from '@/domain/kinema/postgres-host-store';

export const runtime = 'nodejs';

const receiver = new KinemaHostReceiver({
  store: new PostgresKinemaHostCredentialStore(),
  minimumHostVersion: '1.0.0',
  maximumHostVersion: '1.0.0',
});

export const POST = createKinemaHostPostHandler(receiver);
