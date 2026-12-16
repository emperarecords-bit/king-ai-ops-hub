import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Ops Chat reachability. `/` redirects a signed-in owner to `/ops`, but every shell the owner
 * navigated into from there was a one-way door: the workspace rail, the Morning Briefing and the
 * Inbox all linked onward and none linked back to chat, so the only way back was editing the URL
 * by hand. Owner report, 2026-12-16: "there's weirdly no way to click from Fly Dev Projects and
 * click on it and go to the chat page."
 *
 * Source-level assertions (same approach as executor-ui-boundary): these are server components
 * whose rendering needs a tenant and a database, but the link either exists in the shell or it
 * does not, and that is the whole regression.
 */
const shell = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), 'utf8');

describe('Ops Chat is reachable from every owner shell', () => {
  it('is linked from the workspace rail, beside the Inbox', () => {
    const src = shell('src', 'app', 'p', '[projectKey]', 'layout.tsx');
    expect(src).toContain('href="/ops"');
    expect(src).toContain('Ops Chat');
  });

  it('is linked from the Morning Briefing', () => {
    expect(shell('src', 'app', 'projects', 'page.tsx')).toContain('href="/ops"');
  });

  it('is linked from the Inbox', () => {
    expect(shell('src', 'app', 'inbox', 'page.tsx')).toContain('href="/ops"');
  });
});
