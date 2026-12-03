# Deploying Cronkick

Setup until February 2027 (DigitalOcean credit), then move to AWS (see the end).

```
GitHub webhooks / users
        │  https://cronkick.xyz
   Cloudflare (DNS, proxied)
        │  TLS with a Cloudflare Origin certificate
   DO load balancer (nyc3) ── health check /healthz
     ┌──┴──┐
 cronkick-1  cronkick-2     (s-2vcpu-4gb, systemd, port 3000, reachable only from the LB)
     └──┬──┘
 Managed Postgres 17, primary + standby (private network)
```

Both droplets do everything: web, webhooks, dispatch. Postgres row locks (`SKIP LOCKED`) stop them firing the same slot, alerts are claimed in the database before sending, and migrations take an advisory lock. Losing a droplet loses nothing; the other keeps firing.

Cost: 2 × $24 droplets + $10 backups + $12 load balancer + ~$60 Postgres with standby ≈ **$130/mo**, covered by credit.

Every `doctl` command below creates billed resources. Check `doctl balance get` first.

---

## 1. Domain: `cronkick.xyz` (Cloudflare)

`devesh.fun` is on Cloudflare nameservers, so everything happens there.

1. Do step 4 (load balancer) first to get its IP.
2. Cloudflare → `devesh.fun` → **DNS → Add record**: Type `A`, Name `cronkick`, IPv4 = the load balancer IP, Proxy status **Proxied** (orange cloud).
3. **SSL/TLS → Overview**: set encryption mode to **Full (strict)**.
4. **SSL/TLS → Origin Server → Create certificate**: hostnames `cronkick.xyz`, validity 15 years. Save the certificate as `origin.pem` and the key as `origin-key.pem` (only on your laptop, not in the repo). These go on the load balancer in step 4.
5. **Security → Bots**: leave Bot Fight Mode **off**. It can challenge GitHub's webhook deliveries.

## 2. Email: Resend

1. Sign up at resend.com.
2. **Domains → Add domain** → `mail.cronkick.xyz` (a subdomain keeps alert-sending reputation separate from `devesh.fun`).
3. Resend shows 3–4 DNS records (an MX and TXT for SPF on `send.mail.cronkick`, a DKIM TXT `resend._domainkey.mail.cronkick`). Add each in Cloudflare DNS exactly as shown, **DNS only** (grey cloud).
4. Optional but recommended: add a DMARC TXT record, name `_dmarc.mail.cronkick`, value `v=DMARC1; p=none;`.
5. Click **Verify** in Resend (minutes to an hour).
6. **API Keys → Create**: permission *Sending access*, domain `mail.cronkick.xyz`. Put it in `RESEND_API_KEY`; set `MAIL_FROM=Cronkick <alerts@mail.cronkick.xyz>`.

## 3. GitHub App

**Fastest:** `npx tsx scripts/create-github-app.ts`, open http://localhost:3456, click through, and press **Create GitHub App** on GitHub. Every setting below is filled in for you, and the credentials land in `.env.production` (mode 600, gitignored). Add `--org <name>` to create it under an organization.

Or by hand:

github.com → your avatar → **Settings → Developer settings → GitHub Apps → New GitHub App**. Create it under your personal account now; you can transfer it to an organization later.

| Field | Value |
|---|---|
| GitHub App name | the product name (it becomes the slug in `github.com/apps/<slug>`) |
| Homepage URL | `https://cronkick.xyz` |
| Callback URL | `https://cronkick.xyz/callback` |
| Expire user authorization tokens | on |
| Enable Device Flow | on (the `cronkick` CLI logs in with it) |
| Request user authorization (OAuth) during installation | off |
| Webhook → Active | on |
| Webhook URL | `https://cronkick.xyz/webhooks` |
| Webhook secret | output of `openssl rand -hex 32` → `GITHUB_WEBHOOK_SECRET` |
| Repository permissions | **Actions: Read and write**, **Checks: Read-only** (Rescue reads GitHub's error messages on failed jobs), **Contents: Read-only**, Metadata: Read-only (automatic), **Administration: Read and write** (Runners only; see §9) |
| Account permissions | none |
| Subscribe to events | **Push**, **Workflow run**, **Workflow job** (Runners; see §9) (`installation` events are always sent) |
| Where can this GitHub App be installed? | **Any account** |

After **Create GitHub App**:
1. Note the **App ID** → `GITHUB_APP_ID`, the slug from the public page URL → `GITHUB_APP_SLUG`, and the **Client ID** → `GITHUB_CLIENT_ID`.
2. **Generate a new client secret** → `GITHUB_CLIENT_SECRET`.
3. **Generate a private key** (downloads a `.pem`). On servers, copy it to `/etc/cronkick/github-app.pem` (`chown root:cronkick`, `chmod 640`) and set `GITHUB_PRIVATE_KEY_FILE` to that path; systemd env files can't hold multi-line values. Then delete the download.
4. Optional: upload a logo under **Display information**.

Install it on one of your own repos first (the public page → **Install**) to dogfood before anyone else does.

The Marketplace listing comes later (Settings → Developer settings → your app → **List in Marketplace**). It needs the privacy and terms URLs: `https://cronkick.xyz/privacy` and `/terms`.

## 4. DigitalOcean

```bash
doctl compute ssh-key list
SSH_KEYS="$(doctl compute ssh-key list --format ID --no-header | paste -sd, -)"

# Postgres 17: primary + standby (automatic failover)
doctl databases create cronkick-db --engine pg --version 17 --size db-s-1vcpu-2gb --num-nodes 2 --region nyc3 --wait
DB_ID=$(doctl databases list --format ID,Name --no-header | awk '$2=="cronkick-db"{print $1}')
doctl databases db create $DB_ID cronkick
doctl databases user create $DB_ID cronkick

# Two droplets
doctl compute droplet create cronkick-1 cronkick-2 \
  --region nyc3 --size s-2vcpu-4gb --image ubuntu-24-04-x64 --ssh-keys "$SSH_KEYS" \
  --enable-monitoring --enable-backups --tag-name cronkick --user-data-file deploy/cloud-init.yml --wait

# Only the droplets may reach Postgres
doctl databases firewalls append $DB_ID --rule tag:cronkick
doctl databases connection $DB_ID --private --format URI   # use user "cronkick" / db "cronkick" in this URI → DATABASE_URL
doctl databases get-ca $DB_ID --format Certificate --no-header | base64 -d > do-ca.crt   # copy to /etc/cronkick/do-ca.crt on each droplet
# DATABASE_URL must end with ?sslmode=verify-full&sslrootcert=/etc/cronkick/do-ca.crt (DO's CA isn't in the default trust store)

# Load balancer with the Cloudflare origin certificate
CERT_ID=$(doctl compute certificate create --name cf-origin-cronkick --type custom \
  --leaf-certificate-path origin.pem --private-key-path origin-key.pem --format ID --no-header)
doctl compute load-balancer create --name cronkick-lb --region nyc3 --tag-name cronkick \
  --forwarding-rules "entry_protocol:https,entry_port:443,target_protocol:http,target_port:3000,certificate_id:$CERT_ID" \
  --health-check protocol:http,port:3000,path:/healthz,check_interval_seconds:10,response_timeout_seconds:5,healthy_threshold:3,unhealthy_threshold:3
LB_ID=$(doctl compute load-balancer list --format ID,Name --no-header | awk '$2=="cronkick-lb"{print $1}')
doctl compute load-balancer get $LB_ID --format IP          # → the Cloudflare A record in step 1

# Droplets: SSH from your IP only; port 3000 from the load balancer only
MY_IP=$(curl -s https://ifconfig.me)
doctl compute firewall create --name cronkick-fw --tag-names cronkick \
  --inbound-rules "protocol:tcp,ports:22,address:$MY_IP/32 protocol:tcp,ports:3000,load_balancer_uid:$LB_ID" \
  --outbound-rules "protocol:tcp,ports:all,address:0.0.0.0/0,address:::/0 protocol:udp,ports:all,address:0.0.0.0/0,address:::/0"
```

## 5. Secrets and first deploy

On **each** droplet, write `/etc/cronkick/env` (root, mode 600), `/etc/cronkick/github-app.pem` (root:cronkick, 640) and `/etc/cronkick/do-ca.crt` (644). Same values on both. Note `doctl` masks passwords unless you pass `--show`.

`TOKEN_ENC_KEY` (`openssl rand -base64 32`) encrypts the GitHub refresh tokens kept for CLI logins (`web/lib/tokens.ts`). Losing or changing it logs every CLI user out (their next call answers `reauth`), so keep it with `SESSION_SECRET`.

```bash
ssh root@<ip> 'cat > /etc/cronkick/env && chmod 600 /etc/cronkick/env' < my-prod.env
```

The App private key lives only in that root-only file: not in the repo, not in the database.

### Deploys: merge to `main`

Every push to `main` runs **CI/CD** (`.github/workflows/ci.yml`):

```
Test ─────────────┐
                  ├─▶ Migrate database ─▶ Go live: cronkick-1 ─▶ Go live: cronkick-2 ─▶ Check cronkick.xyz
Build and upload ─┘
```

1. **Test** and **Build and upload** run at the same time. Build and upload first checks it can SSH to both servers, so an access problem fails in seconds. The build happens on GitHub, not on the servers, so it never takes CPU from sending triggers. It is uploaded to `/opt/cronkick/releases/<run>-<sha>` on both servers, and nothing that is serving changes. Packages are hard-linked from the live release when `package-lock.json` hasn't changed.
2. **Migrate database** applies new migrations from the new release while the old code still runs, so migrations must keep working with the release before them. Workers also migrate on boot, under the same advisory lock.
3. **Go live** runs one server at a time. It points `/opt/cronkick/current` at the new release, restarts both services and waits until the site serves that exact build. If the server doesn't come up healthy, it is switched back to the previous release and the second server is never touched.
4. **Check cronkick.xyz** confirms the public site serves the release and `/healthz/dispatch` is ok.

CI reaches the droplets over **Tailscale**, never the public internet: the firewall keeps SSH open only to your own IP. Each job joins the tailnet as a short-lived `tag:ci` machine, which removes itself when the job ends, and uses Tailscale SSH, so GitHub holds no SSH key. The tailnet policy lets `tag:ci` reach only `tag:cronkick` (the droplets), only on port 22, only as root. To cut CI off, revoke its OAuth client in the Tailscale admin page.

Secrets live in the `production` environment, which only `main` can deploy to: `TS_OAUTH_CLIENT_ID` and `TS_OAUTH_SECRET` (an OAuth client that can only create `tag:ci` keys), and `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` (the same value as in `/etc/cronkick/env`). Each server keeps the three newest releases.

Each droplet joined once with a `tag:cronkick` auth key:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up --auth-key=<tag:cronkick key> --ssh --hostname=cronkick-1 --accept-dns=false   # cronkick-2 on the other
```

`--accept-dns=false` leaves the droplet's DNS alone, so the database host keeps resolving as before.

**Without CI** (GitHub down, a hotfix from your laptop), run the same steps by hand:

```bash
deploy/push.sh <ip-1> <ip-2>
```

**Rolling back:** go to Actions, open the older run you want back and click **Re-run all jobs**. That release goes live again, and migrations are a no-op. For something faster on one server: `ln -sfn /opt/cronkick/releases/<id> /opt/cronkick/current.next && mv -Tf /opt/cronkick/current.next /opt/cronkick/current && systemctl restart cronkick cronkick-web`.

If you roll back to a release from before the planner watermark (`planner.planned_until`) and stay on it for longer than 2 h, run this before redeploying the newer release:

```sql
UPDATE planner SET planned_until = NULL;
```

The old release keeps planning but never moves the watermark, so without this the next deploy records the rollback as a Cronkick outage and emails Pro accounts about it. With it, the next deploy starts a fresh baseline and records no window for that time.

## 6. Monitoring

- **Uptime:** a free check on `https://cronkick.xyz/healthz` every minute (Better Stack or UptimeRobot), alerting your phone.
- **DigitalOcean:** `doctl monitoring alert create --type v1/insights/droplet/cpu --compare GreaterThan --value 80 --window 5m --tag-name cronkick --emails <you> --description "cronkick cpu"`.
- **Clock:** `ssh root@<ip> timedatectl` should say `System clock synchronized: yes`.
- **Logs:** `ssh root@<ip> journalctl -u cronkick -f`.
- **Delivery gate (PRD §11):** at least 1,000 slots and 99% first attempts within 30 s:
  ```sql
  SELECT count(*), avg(((first_attempt_at - due_at) <= interval '30 seconds')::int) AS within_30s
    FROM slots WHERE first_attempt_at IS NOT NULL;
  ```

## 7. Billing: Dodo Payments

Production takes real payments: `DODO_PAYMENTS_ENVIRONMENT=live_mode` since 2026-12-03. Test mode has its own key, webhook and products, so switching modes means swapping all of them together.

**Live products** (brand **Cronkick** `brnd_0NtHpYJDmTajZZQuhObUC`, so checkout and invoices name Cronkick; its statement descriptor is `DODOPAY_CRONKICK`; the primary brand carries the founder's legal name and Dodo can't rename it):

| Env | Product | Price |
|---|---|---|
| `DODO_PRODUCT_PRO_MONTHLY` | `pdt_0NtHnns3S6jg7gDveR1D8` | $5 / month |
| `DODO_PRODUCT_PRO_YEARLY` | `pdt_0NtHnntpk3h5lzdmyZmqw` | $50 / year |
| `DODO_PRODUCT_TEAM_MONTHLY` | `pdt_0NtHnnvpd9veDFCyKnGWd` | $19 / month |
| `DODO_PRODUCT_TEAM_YEARLY` | `pdt_0NtHnnxfhEs7MgiMxECQF` | $190 / year |
| `DODO_PRODUCT_RUNNER_MINUTES` | `pdt_0NtHnnzQVBC99jLJAvv3O` (meter `mtr_0NtHnnqqdvkomRCpd6NxD`) | $0.012 / minute |

Test mode: Pro `pdt_0NrnuVKhzXTEM0x9oNmPG` / `pdt_0NrnuVMNVcxa8FOXOPBwy`, Team `pdt_0NrnuVNnuh8UukPpFWr3X` / `pdt_0NrnuVOsNIOzHjfXPaBuw`, Runner minutes `pdt_0NtHMh2VVfKTlEP4gYb63` (meter `mtr_0NtHMgwGfq1j5k3sYKoNk`).

**Webhook:** `https://cronkick.xyz/webhooks/dodo`, subscription, payment and payout events (live: `ep_3Mxv4cJrdhR0udk160Te9P6g12c`). Its signing secret → `DODO_WEBHOOK_SECRET`. A dashboard API key can create it (`POST /webhooks`, then `GET /webhooks/{id}/secret`); the API key itself only comes from the dashboard (Developer → API Keys).

**Giving a plan by hand** (comps, support), without a subscription:

```bash
ssh root@<ip> 'cd /opt/cronkick && set -a && . /etc/cronkick/env && sudo -E -u cronkick node_modules/.bin/tsx scripts/set-plan.ts acme pro'
```

## 8. Moving to AWS (February)

Nothing in the code is DigitalOcean-specific.
1. Postgres → RDS for PostgreSQL 17 (Multi-AZ): `pg_dump` from DO, `pg_restore` into RDS, during a short pause.
2. App → the `Dockerfile` on ECS Fargate (2+ tasks behind an ALB; autoscaling optional). Env vars from Secrets Manager.
3. Point the Cloudflare record at the ALB. The GitHub App URLs don't change if the domain stays.
4. Delete the DO resources: `doctl compute load-balancer delete`, `droplet delete`, `databases delete`, `certificate delete`, `firewall delete`.

## 9. Runners

Hosted runners on DigitalOcean droplets (plan: `docs/plans/2026-12-03-001-feat-cronkick-runners-plan.md`). Off until `RUNNERS=on`.

**Where:** `s5-8vcpu-16gb-50gb` (8 vCPU AMD EPYC 9555P, 16 GB, $0.198/h) in **atl1**: `s5` is only sold in atl1, mem1, mkc1 and ric1. Measured 2026-12-03 on one private repo (npm ci + typecheck + redis build): 47 and 52 s against 109–164 s on GitHub's 2-vCPU runner. `c-4` (Intel Xeon 8358) was only 13% faster than GitHub, and 4-vCPU `s5` and premium AMD were no better. The snapshot needs a 50 GB disk at least, hence the `-50gb` size. Runner droplets are tagged `cronkick-runner`; the database only trusts the `cronkick` tag, so they can't reach it.

**One-time setup**
1. Firewall for runner droplets: no inbound, all outbound except mail ports 25, 465 and 587, so a customer job can't send spam. DO firewalls only allow, so TCP is listed as ranges around those ports. (Done: `cronkick-runner-fw`.)
   `doctl compute tag create cronkick-runner && doctl compute firewall create --name cronkick-runner-fw --tag-names cronkick-runner --outbound-rules "protocol:tcp,ports:1-24,address:0.0.0.0/0,address:::/0 protocol:tcp,ports:26-464,address:0.0.0.0/0,address:::/0 protocol:tcp,ports:466-586,address:0.0.0.0/0,address:::/0 protocol:tcp,ports:588-65535,address:0.0.0.0/0,address:::/0 protocol:udp,ports:all,address:0.0.0.0/0,address:::/0 protocol:icmp,address:0.0.0.0/0,address:::/0"`
2. VPC for runners in atl1 (`doctl vpcs create --name cronkick-runners --region atl1`) → `RUNNER_VPC`.
3. Image: `runner-image/build.sh <ssh-key-id>` prints a snapshot id (built in the runner region; else `doctl compute image-action transfer <id> --region atl1`) → `RUNNER_IMAGE`. Rebuild monthly for new runner versions.
4. Spaces bucket for the dependency cache, in atl1 next to the runners (done: `cronkick-runner-cache`, key in `~/.config/cronkick/runner-spaces.env` on the laptop that created it) and a Spaces key → `RUNNER_SPACES_BUCKET`, `RUNNER_SPACES_KEY`, `RUNNER_SPACES_SECRET`.
5. Dodo: a usage-based product "Runner minutes" with a meter on event `runner.minutes`, summing `minutes`, $0.012 per unit, **no free threshold** (Cronkick counts the 500 free minutes itself) → `DODO_PRODUCT_RUNNER_MINUTES`. (Done in both modes; ids in [§ 7](#7-billing-dodo-payments).)
6. Ask DigitalOcean to raise the droplet limit (15 by default, 5 used by other droplets). `RUNNER_MAX` must stay below what's left.

**Env** (`/etc/cronkick/env`, both servers): `RUNNERS=on`, `RUNNER_DO_TOKEN` (a token scoped to droplets), `RUNNER_IMAGE`, `RUNNER_SSH_KEY` (a key id; without one DigitalOcean emails a root password per droplet), optional `RUNNER_VPC` (blank: the region's default VPC), `RUNNER_REGION` (atl1), `RUNNER_SIZE` (s5-8vcpu-16gb-50gb), `RUNNER_POOL` (droplets kept ready, default 1, about $145/month each), `RUNNER_MAX` (default 10), and the Spaces and Dodo values above. Production since 2026-12-03: `RUNNER_POOL=0` (no idle droplet; a job waits about 60 s for one) and `RUNNER_MAX=8`.

**Rollout order**
1. Deploy the code with `RUNNERS` unset. The `workflow_job` handler and agent routes are live but nothing uses them.
2. In the GitHub App settings, add Administration: Read and write and the Workflow job event. Every install gets an approval prompt; until accepted, only Runners is affected.
3. Set the env and restart (`systemctl restart cronkick`).

**Costs to watch:** idle pool droplets, and droplets that a crash left running (the pool loop destroys tagged droplets it doesn't know after 10 minutes).
