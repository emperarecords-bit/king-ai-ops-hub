'use client';

import { useActionState } from 'react';
import { mintPublishToken, revokePublishToken, type MintState, type RevokeState } from './token-actions';

export interface PublishTokenRow {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly lastFour: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

const inputCls =
  'w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]';
const smallBtn =
  'rounded border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)] hover:border-[var(--accent)] hover:text-[var(--foreground)] disabled:opacity-50';

export function PublishTokenPanel({
  projectKey,
  tokens,
}: {
  projectKey: string;
  tokens: readonly PublishTokenRow[];
}) {
  const [mintState, mintAction, minting] = useActionState<MintState, FormData>(mintPublishToken, { error: null });

  return (
    <div>
      <h2 className="mb-1 text-sm font-semibold uppercase tracking-wide text-[var(--muted)]">
        Publish credentials
      </h2>
      <p className="mb-3 text-xs text-[var(--muted)]">
        Lets a render box put finished cuts on this shelf without anyone signing in. A credential can only
        publish media to this workspace — it grants nothing else, and cannot read anything.
      </p>

      <form action={mintAction} className="mb-3 flex flex-wrap items-end gap-2">
        <input type="hidden" name="projectKey" value={projectKey} />
        <label className="flex-1 text-xs">
          <span className="mb-1 block text-[var(--muted)]">What is it for?</span>
          <input name="name" className={inputCls} placeholder="KINEMA render box" required maxLength={120} />
        </label>
        <button type="submit" className={smallBtn} disabled={minting}>
          {minting ? 'Creating…' : 'Create credential'}
        </button>
      </form>

      {mintState.error != null ? (
        <p className="mb-3 text-xs text-[var(--danger)]">{mintState.error}</p>
      ) : null}

      {mintState.secret != null ? (
        <div className="mb-4 rounded border border-[var(--accent)] p-3">
          <p className="mb-1 text-xs font-semibold">
            Copy this now — it is shown once and never again.
          </p>
          <code className="block break-all rounded bg-[var(--background)] p-2 text-xs">{mintState.secret}</code>
          <p className="mt-2 text-xs text-[var(--muted)]">
            If you lose it, revoke the credential and create another. Nothing can retrieve it.
          </p>
        </div>
      ) : null}

      {tokens.length === 0 ? (
        <p className="text-xs text-[var(--muted)]">No publish credentials yet.</p>
      ) : (
        <ul className="space-y-1">
          {tokens.map((t) => (
            <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span>
                <span className="font-semibold">{t.name}</span>{' '}
                <span className="text-[var(--muted)]">
                  kmcp_{t.prefix}…{t.lastFour} · created {t.createdAt}
                  {t.lastUsedAt != null ? ` · last used ${t.lastUsedAt}` : ' · never used'}
                </span>
              </span>
              {t.revokedAt != null ? (
                <span className="text-[var(--muted)]">revoked {t.revokedAt}</span>
              ) : (
                <RevokeButton projectKey={projectKey} tokenId={t.id} />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RevokeButton({ projectKey, tokenId }: { projectKey: string; tokenId: string }) {
  const [state, action, pending] = useActionState<RevokeState, FormData>(revokePublishToken, { error: null });
  return (
    <form action={action} className="flex items-center gap-2">
      <input type="hidden" name="projectKey" value={projectKey} />
      <input type="hidden" name="tokenId" value={tokenId} />
      <button type="submit" className={smallBtn} disabled={pending}>
        {pending ? 'Revoking…' : 'Revoke'}
      </button>
      {state.error != null ? <span className="text-[var(--danger)]">{state.error}</span> : null}
    </form>
  );
}
