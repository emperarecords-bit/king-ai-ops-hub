'use client';

import { useActionState } from 'react';
import { submitWorkspace, type WorkspaceFormState } from './actions';

const initialState: WorkspaceFormState = { error: null };

const inputCls =
  'w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]';

export interface OrgOption {
  orgId: string;
  name: string;
}

export function WorkspaceForm({ orgs }: { orgs: OrgOption[] }) {
  const [state, formAction, pending] = useActionState(submitWorkspace, initialState);

  return (
    <form action={formAction} className="space-y-5">
      {/*
        Only asked when it is a real question. One organization (or none yet) and
        the server resolves it; more than one and it must be chosen here, because
        the server deliberately refuses to pick.
      */}
      {orgs.length > 1 ? (
        <div>
          <label htmlFor="orgId" className="mb-1 block text-sm text-[var(--muted)]">
            Organization
          </label>
          <select id="orgId" name="orgId" required defaultValue="" className={inputCls}>
            <option value="" disabled>
              Choose an organization…
            </option>
            {orgs.map((o) => (
              <option key={o.orgId} value={o.orgId}>
                {o.name}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-[var(--muted)]">
            You own or administer more than one. The workspace, its team and its budget all live
            inside the one you pick — this cannot be changed from here afterwards.
          </p>
        </div>
      ) : null}
      <div>
        <label htmlFor="name" className="mb-1 block text-sm text-[var(--muted)]">
          Workspace name
        </label>
        <input
          id="name"
          name="name"
          required
          minLength={2}
          maxLength={80}
          placeholder='e.g. "AccurateBids" or "Summer Campaign"'
          className={inputCls}
        />
      </div>
      <div>
        <label htmlFor="description" className="mb-1 block text-sm text-[var(--muted)]">
          What is this workspace for? (optional — becomes your team&apos;s first context)
        </label>
        <textarea id="description" name="description" rows={3} maxLength={500} className={inputCls} />
      </div>

      {state.error ? (
        <p role="alert" className="rounded-md bg-[#3a2026] px-3 py-2 text-sm text-[var(--danger)]">
          {state.error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-[var(--accent)] px-5 py-2 text-sm font-semibold text-[#0b0e14] hover:bg-[var(--accent-strong)] disabled:opacity-50"
      >
        {pending ? 'Setting up your team…' : 'Create workspace'}
      </button>
    </form>
  );
}
