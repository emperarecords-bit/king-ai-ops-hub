'use server';

import { redirect } from 'next/navigation';
import { AppError, toPublicMessage } from '@/lib/errors';
import { log } from '@/lib/log';
import { requireUser } from '@/domain/auth/guard';
import { createWorkspace } from '@/domain/projects/provision';

export interface WorkspaceFormState {
  error: string | null;
}

export async function submitWorkspace(
  _prev: WorkspaceFormState,
  formData: FormData,
): Promise<WorkspaceFormState> {
  let projectKey: string;
  try {
    const user = await requireUser();
    // The org picker only renders when the user administers more than one, so an
    // absent/blank value is the ordinary single-org (or brand-new-user) case and
    // is left for createWorkspace to resolve. It is never defaulted here.
    const chosenOrgId = String(formData.get('orgId') ?? '').trim();
    const result = await createWorkspace(user, {
      name: String(formData.get('name') ?? ''),
      description: String(formData.get('description') ?? ''),
      ...(chosenOrgId ? { orgId: chosenOrgId } : {}),
    });
    projectKey = result.projectKey;
  } catch (err) {
    if (!(err instanceof AppError)) log.error('createWorkspace failed', { err });
    return { error: toPublicMessage(err) };
  }
  redirect(`/p/${projectKey}?welcome=1`);
}
