/** The three DigitalOcean calls Runners makes, as an interface so tests use a fake. */
export interface Droplets {
  /** Create one runner droplet; returns DigitalOcean's id. */
  create(name: string, userData: string): Promise<number>;
  /** Destroy it. Already gone (404) is fine. */
  destroy(doId: number): Promise<void>;
  /** Every droplet carrying the runner tag, to find strays the database doesn't know. */
  listTagged(): Promise<{ id: number; createdAt: Date }[]>;
}

export type DropletConfig = { token: string; region: string; size: string; image: string; vpc: string; tag: string; sshKey: string };

export function realDroplets(cfg: DropletConfig): Droplets {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://api.digitalocean.com/v2${path}`, {
      method,
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (method === 'DELETE' && res.status === 404) return null;
    if (!res.ok) throw new Error(`DigitalOcean ${method} ${path} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.status === 204 ? null : res.json();
  };
  return {
    async create(name, userData) {
      const r: any = await call('POST', '/droplets', {
        name, region: cfg.region, size: cfg.size, image: Number(cfg.image) || cfg.image, vpc_uuid: cfg.vpc || undefined,
        tags: [cfg.tag], ssh_keys: [cfg.sshKey], user_data: userData, monitoring: false, ipv6: false,
      });
      return r.droplet.id;
    },
    async destroy(doId) { await call('DELETE', `/droplets/${doId}`); },
    async listTagged() {
      const out: { id: number; createdAt: Date }[] = [];
      for (let page = 1; ; page++) {
        const r: any = await call('GET', `/droplets?tag_name=${encodeURIComponent(cfg.tag)}&per_page=200&page=${page}`);
        out.push(...r.droplets.map((d: any) => ({ id: d.id, createdAt: new Date(d.created_at) })));
        if (r.droplets.length < 200) return out;
      }
    },
  };
}
