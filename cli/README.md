# cronkick

Cronkick from your terminal, for you and your coding agents. Everything the [dashboard](https://cronkick.xyz) does: schedules, runs, Rescue, recipes, settings and billing.

```sh
npx cronkick login     # approve on GitHub once
npx cronkick status
npx cronkick runs nightly --filter late --json
```

Headless (CI, cloud agents): `cronkick token create --name ci` on your machine, then set `CRONKICK_TOKEN`.

Every command takes `--json` and exits `0` ok, `1` error, `2` usage, `3` not logged in, `4` not found, `5` blocked by plan or rule, `6` unavailable.

Full docs: https://cronkick.xyz/docs/cli
