import { handle, type ApiDeps } from '@/lib/api';
import { db } from '@/lib/db';
import { githubUser } from '@/lib/github-user';
import { captureServerEvent } from '@/lib/posthog-server';

export const dynamic = 'force-dynamic';

// The whole /api/v1 surface is routed in web/lib/api.ts, so it can be tested without Next.
const deps: ApiDeps = { db, gh: githubUser(), now: () => new Date(), track: captureServerEvent };
// From the raw path, not the decoded params: a workflow named by `owner/repo/.github/...` arrives as one %2F-encoded segment.
const run = (req: Request) => handle(req, new URL(req.url).pathname.replace(/^\/api\/v1\/?/, ''), deps);

export { run as GET, run as POST, run as PUT, run as DELETE };
