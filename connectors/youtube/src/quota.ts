const zone = "America/Los_Angeles";

const clock = new Intl.DateTimeFormat("en-US", {
  timeZone: zone,
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});

// What the Pacific wall clock reads at an instant, as if it were UTC.
function wall(instant: number): number {
  const parts = Object.fromEntries(
    clock
      .formatToParts(new Date(instant))
      .map((part) => [part.type, part.value]),
  );
  return Date.UTC(
    Number(parts["year"]),
    Number(parts["month"]) - 1,
    Number(parts["day"]),
    Number(parts["hour"]),
    Number(parts["minute"]),
    Number(parts["second"]),
  );
}

/**
 * The next midnight in Pacific time, when YouTube resets the day's quota, as an
 * ISO time. A Pacific day is 23, 24 or 25 hours long, so the offset is read at
 * the guess and again at the answer.
 */
export function nextPacificMidnight(now: number): string {
  const local = new Date(wall(now));
  const target = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() + 1,
  );
  let instant = target - (wall(target) - target);
  instant = target - (wall(instant) - instant);
  return new Date(instant).toISOString();
}
