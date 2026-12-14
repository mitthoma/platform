// Decides whether this build may apply database migrations.
//
// On Vercel, preview builds (every branch and pull request) and production
// builds are given the same database address. If a preview build applied
// migrations, a pull request could change the production database before
// anyone had reviewed or merged it. So on a build machine, migrations run
// only when the build says it is the production one.
//
// The rule fails safe: a build machine that does not say which kind of build
// it is does not migrate. A missed migration fails loudly at the health check
// or in the next production build's log. A wrong one may not be undoable.

/** @param {Record<string, string | undefined>} env */
export function mayMigrate(env) {
  const onBuildMachine = Boolean(env.VERCEL || env.CI);
  if (!onBuildMachine) return { run: true, why: 'not a build machine' };
  if (env.VERCEL_ENV === 'production') return { run: true, why: 'production build' };
  return { run: false, why: env.VERCEL_ENV ? `${env.VERCEL_ENV} build` : 'a build machine that did not say which kind of build this is' };
}
