import { NextResponse, type NextRequest } from 'next/server';
import { decideMfaGate, mfaEnrollmentRequired } from '@/lib/mfa-policy';
import { safeNext } from '@/lib/safe-next';
import { createServerClient } from '@supabase/ssr';

/** The step-up screen. Must stay reachable whenever MFA is outstanding, or the gate is a dead end. */
const MFA_STEP_UP_PATH = '/login/mfa';

/**
 * Session refresh and CSP. Authorization decisions live in requireTenant() at
 * the data boundary — middleware is a UX nicety (redirect anonymous users to
 * /login), never a security control.
 *
 * CSP (Sprint 10, closing the deployment blocker): production gets a
 * per-request nonce, so Next's hydration bootstrap runs while arbitrary
 * injected script does not. Development keeps 'unsafe-inline'/'unsafe-eval'
 * because HMR needs eval and the dev overlay injects unnonced script — the
 * shipped artifact is what must be strict.
 */
function buildCsp(nonce: string, isDev: boolean): string {
  const scriptSrc = isDev
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'"
    : // strict-dynamic lets nonced Next bootstrap load its own chunks;
      // browsers honoring it ignore the 'self' fallback, which is retained
      // only for older engines.
      `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`;
  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'self'",
    "object-src 'none'",
  ].join('; ');
}

export async function middleware(request: NextRequest) {
  const isDev = process.env.NODE_ENV !== 'production';
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = buildCsp(nonce, isDev);

  // Next reads x-nonce off the REQUEST to nonce its own inline scripts.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('content-security-policy', csp);

  let response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('content-security-policy', csp);

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) return response;

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        // Rebuild with the SAME modified request headers, or the nonce and
        // CSP are silently dropped on any request that refreshes a session.
        response = NextResponse.next({ request: { headers: requestHeaders } });
        response.headers.set('content-security-policy', csp);
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
      },
    },
  });

  // Refreshes the token if expired; the RESULT is not used for authorization.
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { pathname } = request.nextUrl;
  // /api/health is an unauthenticated liveness probe for the load balancer
  // (O-21) — it exposes only aggregate up/down, never tenant data.
  // /api/mcp authenticates with its OWN bearer token (api_tokens; Phase 5) and
  // has no cookie/session path by design — the Supabase-session check here
  // would 401 every legitimate MCP client, so it passes through to the route's
  // authenticateMcp gate (which fails closed without a valid token).
  // The runner-facing verification endpoints authenticate with EITHER a runner BEARER credential OR a
  // session (requireRunnerOrTenant / self-gating routes). Like /api/mcp, the Supabase-session check
  // here would 401 a legitimate bearer-only runner, so these pass through to the route's own gate
  // (which fails closed). Covered: the ingest path, the contract-retrieval paths
  // (…/verification/requests and …/verification/requests/<id>), and the runner UPLOAD paths
  // (…/verification/uploads and …/verification/uploads/<grantId>). The runner-keys ADMIN subpaths are
  // NOT covered — they stay session-gated.
  const isRunnerIngest = /^\/api\/p\/[^/]+\/verification(?:\/requests(?:\/[^/]+)?|\/uploads(?:\/[^/]+)?)?$/.test(pathname);
  const isPublic =
    pathname === '/login' ||
    pathname.startsWith('/auth') ||
    pathname === '/api/health' ||
    pathname === '/api/live' ||
    pathname === '/api/mcp' ||
    pathname === '/api/kinema/v1/host' ||
    isRunnerIngest ||
    // PWA install: browsers fetch the manifest WITHOUT session cookies; a
    // login redirect here would serve HTML and break installability. The
    // manifest contains no tenant data. (Icon PNGs are already excluded by
    // the matcher's extension rule.)
    pathname === '/manifest.webmanifest';

  if (!user && !isPublic) {
    // API callers get a JSON 401 (a login-page redirect would arrive as a 200
    // HTML body to a fetch() and mask the real condition). Route handlers
    // still run requireTenant — this is presentation, not the security gate.
    if (pathname.startsWith('/api/')) {
      return Response.json(
        { error: 'Not signed in.' },
        { status: 401, headers: { 'content-security-policy': csp } },
      );
    }
    const redirect = request.nextUrl.clone();
    // Carry the REQUESTED destination through sign-in. Without this the path is thrown away and
    // login lands on a hardcoded page — which silently defeated the PWA's start_url (/ops): every
    // cold launch from the home screen bounced through /login and came back somewhere else.
    // safeNext() rejects off-origin and loop-inducing values, so only a real in-app path survives.
    const wanted = safeNext(`${pathname}${request.nextUrl.search}`, '');
    redirect.pathname = '/login';
    redirect.search = '';
    if (wanted !== '' && wanted !== '/') redirect.searchParams.set('next', wanted);
    const redirectResponse = NextResponse.redirect(redirect);
    redirectResponse.headers.set('content-security-policy', csp);
    return redirectResponse;
  }

  // Multi-factor step-up. Same division of labour as the sign-in redirect above: this is the UX
  // (send the owner to a screen that explains what to do), while the real gate is requireUser() at
  // the identity boundary, which throws MfaRequiredError no matter what middleware did.
  if (user && !isPublic) {
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    const decision = decideMfaGate({
      assurance: aal ? { currentLevel: aal.currentLevel, nextLevel: aal.nextLevel } : null,
      requireEnrollment: mfaEnrollmentRequired(),
    });

    // What stays reachable while MFA is outstanding, by stage:
    //  - 'challenge' (a verified factor EXISTS): the step-up screen, and nothing else. Notably NOT
    //    /settings/security — an aal1 session that could reach factor management might simply
    //    delete the factor and walk through the gate. (removeFactor() asserts aal2 itself too;
    //    this is the outer of the two locks.)
    //  - 'enroll' (no factor yet): also the security settings page, because completing enrolment
    //    there is the only way out of this state.
    const allowedWhilePending =
      decision === 'enroll'
        ? pathname === MFA_STEP_UP_PATH || pathname.startsWith('/settings/security')
        : pathname === MFA_STEP_UP_PATH;

    if (decision !== 'ok' && !allowedWhilePending) {
      if (pathname.startsWith('/api/')) {
        // A fetch() must not receive the step-up HTML as a 200 body. 403 + a machine-readable code
        // so a client can tell "step up" apart from "sign in".
        return Response.json(
          { error: 'Two-factor authentication required.', code: 'mfa_required', stage: decision },
          { status: 403, headers: { 'content-security-policy': csp } },
        );
      }
      const redirect = request.nextUrl.clone();
      const wanted = safeNext(`${pathname}${request.nextUrl.search}`, '');
      redirect.pathname = MFA_STEP_UP_PATH;
      redirect.search = '';
      if (wanted !== '' && wanted !== '/') redirect.searchParams.set('next', wanted);
      const redirectResponse = NextResponse.redirect(redirect);
      redirectResponse.headers.set('content-security-policy', csp);
      return redirectResponse;
    }
  }

  return response;
}

export const config = {
  matcher: [
    // Everything except static assets.
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
