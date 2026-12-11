'use client';

import { useActionState } from 'react';
import { verifyStepUp, type StepUpState } from './actions';

const initialState: StepUpState = { error: null };

export function StepUpForm({ factorId, next }: { factorId: string; next: string }) {
  const [state, formAction, pending] = useActionState(verifyStepUp, initialState);

  return (
    <form action={formAction} className="space-y-4">
      {/* Both re-validated server-side: a hidden field is attacker-editable, and the factor id is
          only meaningful for the session's own user anyway (Supabase scopes it to the caller). */}
      <input type="hidden" name="factorId" value={factorId} />
      <input type="hidden" name="next" value={next} />

      <div>
        <label htmlFor="code" className="mb-1 block text-sm text-[var(--muted)]">
          Authenticator code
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
          autoFocus
          placeholder="123456"
          className="w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-center text-lg tracking-[0.3em] outline-none focus:border-[var(--accent)]"
        />
      </div>

      {state.error ? (
        <p role="alert" className="rounded-md bg-[#3a2026] px-3 py-2 text-sm text-[var(--danger)]">
          {state.error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={pending}
        className="w-full rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[#0b0e14] transition-colors hover:bg-[var(--accent-strong)] disabled:opacity-50"
      >
        {pending ? 'Verifying…' : 'Verify'}
      </button>
    </form>
  );
}
