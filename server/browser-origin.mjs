export function acceptsOrigin({ origin, host }) {
  // Native clients (including CrewDesk) normally omit Origin.
  if (origin === undefined) return true;
  return !!host && (origin === `http://${host}` || origin === `https://${host}`);
}
