import { NextResponse, type NextRequest } from 'next/server';
import { captureServerEvent } from '@/lib/posthog-server';
import { githubUser } from '@/lib/github-user';
import { encodeSession, sessionCookie } from '@/lib/session';

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get('code');
  const state = req.nextUrl.searchParams.get('state');
  if (!code || !state || state !== req.cookies.get('oauth_state')?.value) {
    return new NextResponse('Sign-in expired. Go back and try again.', { status: 400 });
  }
  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, code }),
  });
  const { access_token: token } = await tokenRes.json();
  if (!token) return new NextResponse('GitHub sign-in failed. Try again.', { status: 400 });

  const gh = githubUser();
  const user = await gh.user(token);
  const installs = await gh.installations(token);
  await captureServerEvent(`github:${user.id}`, 'github_login_completed', { installation_count: installs.length });
  // The token is dropped here; the session keeps only who signed in and what they can see.
  const res = NextResponse.redirect(new URL(req.cookies.get('oauth_next')?.value ?? '/dashboard', process.env.BASE_URL));
  res.cookies.set(sessionCookie.name, encodeSession({ userId: user.id, login: user.login, installs }), {
    httpOnly: true, secure: process.env.BASE_URL?.startsWith('https://'), sameSite: 'lax', path: '/', maxAge: sessionCookie.maxAge,
  });
  res.cookies.delete('oauth_state');
  res.cookies.delete('oauth_next');
  return res;
}
