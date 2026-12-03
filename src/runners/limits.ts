// Runners constants, shared by the worker and the web app (no imports, so the web bundle stays clean).

/** The `runs-on:` label that sends a job to Cronkick. */
export const LABEL = 'cronkick-4vcpu';
/** USD per minute after the free minutes (the Dodo meter's price; shown on the dashboard). */
export const RUNNER_PRICE = 0.006;
/** Free minutes every account gets each calendar month (UTC), with no card. */
export const FREE_MINUTES = 1000;
// ponytail: starting values from the plan; tune once real usage shows where they bite.
export const LIMITS = {
  free: { concurrent: 2, minutes: 60 },
  paid: { concurrent: 20, minutes: 360 },
};
