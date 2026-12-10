/**
 * Free slots for online booking (FR-BOOK-01/02). Pure: the route loads hours, bookings and
 * leaves, this decides. A slot needs the dentist inside their hours for that branch and day,
 * free (with the buffer either side), and at least one chair free for the visit itself.
 */
export interface Span { start: number; end: number } // epoch ms
export interface DentistDay { id: string; name: string; hours: { from: number; to: number }[]; busy: Span[] } // hours: minutes past midnight

export interface SlotQuery {
  /** Instant of local midnight for the requested day, and the instant `minutes` past it. */
  at: (minutes: number) => number;
  dentists: DentistDay[];
  chairs: number;
  chairBusy: Span[][];  // per chair (index 0 = chair 1)
  durationMin: number;
  stepMin: number;
  bufferMin: number;
  earliest: number;     // now + lead time
  latest: number;       // now + horizon
}
export interface Slot { starts_at: string; dentist_id: string; dentist_name: string; chair: number }

const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

export function freeSlots(q: SlotQuery): Slot[] {
  const out: Slot[] = [];
  const dur = q.durationMin * 60_000, buf = q.bufferMin * 60_000;
  for (const d of q.dentists) {
    for (const h of d.hours) {
      for (let m = h.from; m + q.durationMin <= h.to; m += q.stepMin) {
        const start = q.at(m);
        if (start < q.earliest || start > q.latest) continue;
        const visit = { start, end: start + dur };
        const guarded = { start: start - buf, end: start + dur + buf };
        if (d.busy.some((b) => overlaps(b, guarded))) continue;
        const chair = Array.from({ length: q.chairs }, (_, i) => i).find((i) => !(q.chairBusy[i] ?? []).some((b) => overlaps(b, visit)));
        if (chair === undefined) continue;
        out.push({ starts_at: new Date(start).toISOString(), dentist_id: d.id, dentist_name: d.name, chair: chair + 1 });
      }
    }
  }
  return out.sort((a, b) => a.starts_at.localeCompare(b.starts_at) || a.dentist_name.localeCompare(b.dentist_name));
}

/** "Any dentist": one entry per time, the first dentist free then. */
export function firstPerTime(slots: Slot[]): Slot[] {
  const seen = new Set<string>();
  return slots.filter((s) => (seen.has(s.starts_at) ? false : (seen.add(s.starts_at), true)));
}
