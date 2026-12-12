'use client';

import { useActionState } from 'react';
import { manageMfa, type SecurityState } from './actions';

const initialSecurityState: SecurityState = { error: null, notice: null, offer: null };

interface FactorRow {
  id: string;
  friendlyName: string | null;
  createdAt: string | null;
}

export function MfaSetupForm({
  factors,
  canRemove,
}: {
  factors: FactorRow[];
  canRemove: boolean;
}) {
  const [state, formAction, pending] = useActionState(manageMfa, initialSecurityState);

  // The server echoes a fresh offer back in state; it outranks the page's snapshot, so finishing
  // a setup does not need a navigation to look right.
  const offer = state.offer;
  const enrolled = factors.length > 0 && offer === null;

  return (
    <div className="space-y-4">
      {state.notice ? (
        <p role="status" className="rounded-md bg-[#17301f] px-3 py-2 text-sm text-[var(--success)]">
          {state.notice}
        </p>
      ) : null}
      {state.error ? (
        <p role="alert" className="rounded-md bg-[#3a2026] px-3 py-2 text-sm text-[var(--danger)]">
          {state.error}
        </p>
      ) : null}

      {offer ? (
        <form action={formAction} className="space-y-4">
          <input type="hidden" name="intent" value="confirm" />
          <input type="hidden" name="factorId" value={offer.factorId} />
          {/* Round-tripped so a mistyped digit re-renders the SAME QR instead of stranding the
              user with a secret their app has already stored. */}
          <input type="hidden" name="qrCodeDataUri" value={offer.qrCodeDataUri} />
          <input type="hidden" name="secret" value={offer.secret} />

          <ol className="list-decimal space-y-2 pl-5 text-sm">
            <li>Scan this code with your authenticator app.</li>
            <li>Enter the six-digit code it shows.</li>
          </ol>

          <div className="flex justify-center rounded-md bg-white p-3">
            {/* An <img> with an SVG data URI; the QR markup is never injected into the DOM as raw
                HTML, because an <svg> can carry a <script>. See toQrDataUri. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={offer.qrCodeDataUri} alt="Two-factor setup QR code" width={180} height={180} />
          </div>

          <details className="text-xs text-[var(--muted)]">
            <summary className="cursor-pointer">Can&apos;t scan it?</summary>
            <p className="mt-2 break-all font-mono text-[var(--foreground)]">{offer.secret}</p>
            <p className="mt-1">Enter that key into your authenticator app by hand.</p>
          </details>

          <div>
            <label htmlFor="code" className="mb-1 block text-sm text-[var(--muted)]">
              Six-digit code
            </label>
            <input
              id="code"
              name="code"
              type="text"
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              placeholder="123456"
              className="w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-center text-lg tracking-[0.3em] outline-none focus:border-[var(--accent)]"
            />
          </div>

          <button
            type="submit"
            disabled={pending}
            className="w-full rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[#0b0e14] hover:bg-[var(--accent-strong)] disabled:opacity-50"
          >
            {pending ? 'Verifying…' : 'Turn on two-factor authentication'}
          </button>
        </form>
      ) : enrolled ? (
        <div className="space-y-3">
          <ul className="space-y-2 text-sm">
            {factors.map((f) => (
              <li key={f.id} className="flex items-center justify-between gap-3">
                <span>
                  {f.friendlyName ?? 'Authenticator'}
                  {f.createdAt ? (
                    <span className="ml-2 text-xs text-[var(--muted)]">
                      added {new Date(f.createdAt).toLocaleDateString()}
                    </span>
                  ) : null}
                </span>
                {canRemove ? (
                  <form action={formAction}>
                    <input type="hidden" name="intent" value="remove" />
                    <input type="hidden" name="factorId" value={f.id} />
                    <button
                      type="submit"
                      disabled={pending}
                      className="rounded-md border border-[var(--border)] px-3 py-1 text-xs text-[var(--danger)] hover:border-[var(--danger)] disabled:opacity-50"
                    >
                      Remove
                    </button>
                  </form>
                ) : null}
              </li>
            ))}
          </ul>
          {canRemove ? null : (
            <p className="text-xs text-[var(--muted)]">
              Sign in with your authenticator code to manage or remove it.
            </p>
          )}
        </div>
      ) : (
        <form action={formAction}>
          <input type="hidden" name="intent" value="start" />
          <button
            type="submit"
            disabled={pending}
            className="w-full rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[#0b0e14] hover:bg-[var(--accent-strong)] disabled:opacity-50"
          >
            {pending ? 'Starting…' : 'Set up two-factor authentication'}
          </button>
        </form>
      )}
    </div>
  );
}
