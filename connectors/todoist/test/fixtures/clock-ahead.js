/* global process */
// Preloaded into a connector process so that its wall clock runs
// `TODOIST_TEST_DAYS_AHEAD` days ahead of the stubs'.
const days = Number(process.env.TODOIST_TEST_DAYS_AHEAD ?? "0");
const ahead = days * 24 * 60 * 60 * 1000;
const Real = Date;

class Ahead extends Real {
  constructor(...args) {
    if (args.length === 0) super(Real.now() + ahead);
    else super(...args);
  }

  static now() {
    return Real.now() + ahead;
  }
}

globalThis.Date = Ahead;
