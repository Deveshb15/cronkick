import { Callout, Code, Doc, H2, Terms } from '@/components/docs';
import { docMeta } from '@/lib/docs';
import { FREE_MINUTES, LABEL, LIMITS, RUNNER_PRICE } from '../../../../src/runners/limits.ts';

export const metadata = docMeta('/docs/runners');

export default function Runners() {
  return (
    <Doc href="/docs/runners">
      <p>Cronkick Runners run your GitHub Actions jobs on 8 vCPU machines (AMD EPYC, Zen 5), with a cache kept next to them. In our test, a job running npm ci, a typecheck and a C build took 47–52 seconds, against 109–164 seconds on GitHub’s standard runner for private repositories. They work on personal accounts as well as organizations, for public and private repositories.</p>

      <H2 id="switch">Switch a job</H2>
      <p>Change <code>runs-on:</code> and push. Nothing else in the workflow changes.</p>
      <Code title=".github/workflows/ci.yml">{`jobs:
  build:
    runs-on: ${LABEL}
    steps:
      - uses: actions/checkout@v5
      - run: npm ci && npm test`}</Code>
      <p>The machine runs Ubuntu 24.04 with Docker, Node 22, Python 3, git and build tools. <code>sudo</code> works without a password, as on GitHub’s runners. Every job gets a fresh machine that is destroyed when the job ends, so nothing from one job reaches the next.</p>

      <H2 id="access">The extra permission</H2>
      <p>To register a runner on a repository, GitHub requires the app’s <strong>Administration</strong> permission. Accept it once in your GitHub settings; the Runners page in your dashboard links there. If you don’t, every other Cronkick feature keeps working, and jobs with <code>{LABEL}</code> wait with the reason shown. What the permission allows and what Cronkick does with it: <a href="/docs/security#runners">Permissions and security</a>.</p>

      <H2 id="cache">Caching dependencies</H2>
      <p>Swap <code>actions/cache</code> for the Cronkick cache action. It takes the same inputs and keeps the cache next to the runners.</p>
      <Code title="In a job">{`- uses: Deveshb15/cronkick/actions/cache@main
  with:
    path: ~/.npm
    key: npm-\${{ hashFiles('package-lock.json') }}
    restore-keys: npm-`}</Code>
      <p>This is the one change besides <code>runs-on:</code>. GitHub’s own cache action talks only to GitHub’s cache service, and we don’t intercept it. Each cache belongs to one repository and branch. A branch also reads its default branch’s caches. Pull requests from forks never save a cache, so they can’t plant one your branches would read. Each repository keeps up to 10 GB; the least recently used entries go first.</p>

      <H2 id="pricing">Pricing</H2>
      <Terms rows={[
        ['Free', `${FREE_MINUTES.toLocaleString()} minutes every month, no card. Resets on the 1st (UTC).`],
        ['After that', `$${RUNNER_PRICE} a minute, billed monthly. Add a card on the Runners page or with cronkick runners checkout.`],
        ['Rounding', 'Each job rounds up to the next whole minute, like GitHub.'],
      ]} />
      <p>Without a card, jobs wait once the free minutes are used, and the dashboard says why. A job that starts with free minutes left always finishes; minutes past the allowance on such a job are not charged.</p>

      <H2 id="limits">Limits</H2>
      <Terms rows={[
        ['Without a card', `${LIMITS.free.concurrent} jobs at once, ${LIMITS.free.minutes} minutes per job.`],
        ['With a card', `${LIMITS.paid.concurrent} jobs at once, ${LIMITS.paid.minutes / 60} hours per job.`],
      ]} />
      <p>A job past its time limit is cancelled. Extra jobs wait their turn. Jobs that look like crypto mining are stopped and Runners is suspended for the account; reply to the email to appeal. Your schedules are never affected.</p>

      <Callout title="Starting a job">
        <p>Cronkick keeps machines booted and waiting. A job that finds one starts as soon as GitHub hands it over. When more jobs arrive than are waiting, the extra ones wait about a minute for a machine to boot.</p>
      </Callout>

      <H2 id="cli">From the terminal</H2>
      <p><code>cronkick runners</code> shows minutes used and left, cost, and recent jobs with why any are waiting. <code>cronkick runners checkout</code> adds a card. Every command takes <code>--json</code>. See <a href="/docs/cli">CLI and agents</a>.</p>
    </Doc>
  );
}
