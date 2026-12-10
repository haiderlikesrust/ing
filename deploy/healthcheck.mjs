// Docker's health check. The keeper has no HTTP port; Swarm restarts it if its process exits.
if (process.env.ROLE === 'keeper') process.exit(0);
fetch(`http://127.0.0.1:${process.env.PORT ?? 3000}/api/health`).then(
  (r) => process.exit(r.ok ? 0 : 1),
  () => process.exit(1),
);
