const base = Math.trunc(Date.now() / 1000) * 1000;

export function activityFixtureTime(index: number): string {
  return new Date(base + index * 1_000).toISOString();
}
