/** Wall-clock helpers in a branch's timezone (Intl only, no extra dependency). */

const parts = (d: Date, tz: string) => {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(d);
  const v = (t: string) => p.find((x) => x.type === t)!.value;
  return { ymd: `${v('year')}-${v('month')}-${v('day')}`, hour: Number(v('hour')), minute: Number(v('minute')), weekday: v('weekday') };
};
const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Date, minutes past midnight and weekday (0 = Sunday) of an instant in `tz`. */
export function wallClock(d: Date, tz: string) {
  const p = parts(d, tz);
  return { ymd: p.ymd, minutes: p.hour * 60 + p.minute, dow: DOW[p.weekday] };
}

/** The instant at which the clock in `tz` reads `ymd` + `minutes` past midnight. Handles DST by re-checking. */
export function zonedToUtc(ymd: string, minutes: number, tz: string): Date {
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0'), mm = String(minutes % 60).padStart(2, '0');
  let guess = new Date(`${ymd}T${hh}:${mm}:00Z`);
  for (let i = 0; i < 2; i++) {
    const w = wallClock(guess, tz);
    const shown = new Date(`${w.ymd}T${String(Math.floor(w.minutes / 60)).padStart(2, '0')}:${String(w.minutes % 60).padStart(2, '0')}:00Z`);
    const target = new Date(`${ymd}T${hh}:${mm}:00Z`);
    guess = new Date(guess.getTime() + (target.getTime() - shown.getTime()));
  }
  return guess;
}

export const hhmmToMinutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** "Thursday 10 Dec, 4:30 pm" in the patient's language, in the branch's timezone. */
export function fmtVisit(d: Date, tz: string, locale: 'ar' | 'en') {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', {
    timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit',
  }).format(d);
}
