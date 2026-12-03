import { Callout, Code, Doc, H2, Terms } from '@/components/docs';
import { docMeta } from '@/lib/docs';

export const metadata = docMeta('/docs/cli');

// Keep in sync with cli/src/main.js (HELP and EXIT) and web/lib/api.ts.
export default function Cli() {
  return (
    <Doc href="/docs/cli">
      <H2 id="install">Install and log in</H2>
      <p>The CLI needs Node 22 or later. Log in once; it opens GitHub, you approve, and a Cronkick token is saved to <code>~/.config/cronkick/config.json</code>, readable only by you.</p>
      <Code>{'npx cronkick login\nnpx cronkick status'}</Code>
      <p>The token acts as you: it can see and change every account you can see on GitHub, and nothing else. Cronkick re-checks that list with GitHub every hour, so losing access to an organization on GitHub takes effect within the hour, as on the dashboard. See and revoke tokens in Settings → CLI and agents, or with <code>cronkick token list</code> and <code>cronkick token revoke &lt;id&gt;</code>.</p>

      <H2 id="headless">CI and cloud agents</H2>
      <p>Where nobody can approve a login, make a separate token on your own machine and set it as <code>CRONKICK_TOKEN</code>:</p>
      <Code>{'cronkick token create --name ci   # shown once\nexport CRONKICK_TOKEN=ck_…'}</Code>
      <p><code>CRONKICK_URL</code> and <code>CRONKICK_ORG</code> override the saved server and account. <code>cronkick login --with-token</code> reads a token from stdin and saves it.</p>

      <H2 id="commands">Commands</H2>
      <p>Commands that work on one account take it from <code>--org</code> (an id or the GitHub login), then <code>CRONKICK_ORG</code>, then <code>cronkick use &lt;org&gt;</code>, then the only account you have. A workflow is its id, name, file name, path, or <code>owner/repo:name</code>; when a name matches more than one, the error lists them.</p>
      <Terms rows={[
        [<code key="a">login · logout · whoami · token list|create|revoke</code>, 'Your login and tokens.'],
        [<code key="b">orgs [--refresh] · use &lt;org&gt;</code>, 'The GitHub accounts Cronkick is installed on, and which one is the default.'],
        [<code key="c">install [--wait]</code>, 'Opens GitHub to install Cronkick on another account. With --wait, returns once the new account shows up.'],
        [<code key="d">repos</code>, 'Opens GitHub to choose which repositories Cronkick can see.'],
        [<code key="e">status [--attention]</code>, 'The overview: health, next kick, last 24 hours, every workflow and what needs a look.'],
        [<code key="f">runs [workflow] [--filter …] [--before …] [--after …] [--day …]</code>, 'Recent runs across the account, or one workflow’s history, a page at a time.'],
        [<code key="g">workflow &lt;workflow&gt; [--range 24h|7d|30d|90d]</code>, 'One workflow: schedules, fixes it needs, delay stats, and the switch from schedule: if it’s still on GitHub’s schedule.'],
        [<code key="h">switch hide|show &lt;workflow&gt;</code>, 'Keep a workflow on GitHub’s schedule, or list it again.'],
        [<code key="rn">runners · runners checkout · runners portal</code>, 'Runners: access, minutes used and left, cost, recent jobs and why any wait; add a card; runner billing.'],
        [<code key="i">rescue [--all] · rescue mode off|shadow|rerun · rescue enable|disable &lt;workflow&gt;</code>, 'Rescue’s findings and settings.'],
        [<code key="j">recipes · recipe &lt;slug&gt; [--write]</code>, 'Agent workflows in the account, the recipe catalog, and a recipe’s workflow file (--write saves it to .github/workflows).'],
        [<code key="k">settings · settings alert-email &lt;email&gt;</code>, 'Alert email, plan and usage.'],
        [<code key="l">billing · upgrade [--yearly] [--wait] · billing portal</code>, 'Plan and subscription. Paying and changing cards happen on Dodo’s page; the CLI opens it.'],
      ]} />
      <Callout title="Steps only GitHub or Dodo can do">Installing the app, choosing repositories and paying happen on GitHub’s or Dodo’s own pages. The CLI prints and opens the link (<code>--no-open</code> only prints it), and <code>--wait</code> polls until the change shows up in Cronkick.</Callout>

      <H2 id="agents">For agents</H2>
      <ul>
        <li>Pass <code>--json</code>. Data goes to stdout as JSON; on failure stdout holds <code>{'{"error":{"code","message"}}'}</code> and stderr a sentence for people.</li>
        <li>Branch on the exit code, not the text.</li>
        <li>Schedules live in your repository as <code># cronkick:</code> lines (see <a href="/docs/marker">the marker</a>), so add or change them by editing the workflow file and pushing; <code>cronkick workflow</code> shows the result.</li>
      </ul>
      <Terms rows={[
        ['0', 'Done.'],
        ['1', 'Unexpected error.'],
        ['2', 'Bad usage, or an ambiguous workflow name.'],
        ['3', 'Not logged in, token revoked, or GitHub no longer accepts the login: run cronkick login.'],
        ['4', 'Not found, or not an account you can see.'],
        ['5', 'Blocked by the plan or a rule (for example re-runs on Free).'],
        ['6', 'Cronkick or GitHub unavailable; retry later.'],
      ]} />

      <H2 id="api">The API underneath</H2>
      <p>The CLI is a thin client of <code>/api/v1</code>, which takes the same token as <code>Authorization: Bearer ck_…</code> and answers <code>{'{"data": …}'}</code>. It’s the same data and rules as the dashboard. Paths may change before 1.0; the CLI’s commands and exit codes won’t.</p>
    </Doc>
  );
}
