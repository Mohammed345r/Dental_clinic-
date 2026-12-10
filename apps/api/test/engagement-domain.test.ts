import { describe, expect, it } from 'vitest';
import { parseReply, render } from '../src/domain/messages.js';
import { firstPerTime, freeSlots, type SlotQuery } from '../src/domain/slots.js';
import { wallClock, zonedToUtc } from '../src/domain/time.js';

describe('reply reading (FR-REM-02)', () => {
  it.each([
    ['1', 'confirm'], ['١', 'confirm'], ['تأكيد', 'confirm'], ['أكد', 'confirm'], ['نعم ان شاء الله', 'confirm'], ['Yes', 'confirm'], ['تمام!', 'confirm'],
    ['2', 'cancel'], ['٢', 'cancel'], ['إلغاء', 'cancel'], ['الغي الموعد', 'cancel'], ['cancel', 'cancel'], ['مش هاجي', 'cancel'],
    ['3', 'reschedule'], ['٣', 'reschedule'], ['تأجيل', 'reschedule'], ['ميعاد تاني', 'reschedule'], ['Reschedule', 'reschedule'],
  ])('%s → %s', (text, action) => expect(parseReply(text)).toBe(action));

  it.each(['', 'hello', 'ممكن أسأل سؤال؟', '12'])('leaves "%s" for a person', (text) => expect(parseReply(text)).toBeNull());
});

describe('message templates (FR-REM-01)', () => {
  const p = { first_name: 'Mona', clinic: 'Smile', branch: 'Main', dentist: 'Dr Sara', when: 'Sunday 3 January, 10:00', link: 'https://x/r/abc' };
  it('renders the confirmation in both languages with the reply options and link', () => {
    expect(render('appt_confirmation', p, 'en')).toContain('Reply 1 to confirm');
    expect(render('appt_confirmation', p, 'en')).toContain('https://x/r/abc');
    expect(render('appt_confirmation', { ...p, first_name: 'منى' }, 'ar')).toMatch(/^أهلًا منى/);
  });
  it('falls back visibly for an unknown template', () => {
    expect(render('nope', { a: 1 }, 'en')).toBe('[nope] {"a":1}');
  });
});

describe('branch time', () => {
  it('converts wall-clock time in the branch timezone to an instant', () => {
    expect(zonedToUtc('2027-01-03', 10 * 60, 'Africa/Cairo').toISOString()).toBe('2027-01-03T08:00:00.000Z');
    expect(zonedToUtc('2027-01-03', 10 * 60, 'Asia/Riyadh').toISOString()).toBe('2027-01-03T07:00:00.000Z');
    expect(zonedToUtc('2027-01-03', 0, 'Asia/Dubai').toISOString()).toBe('2027-01-02T20:00:00.000Z');
  });
  it('round-trips through wallClock, including summer time in Cairo', () => {
    for (const [d, tz] of [['2027-07-04', 'Africa/Cairo'], ['2027-01-03', 'Africa/Cairo'], ['2027-03-10', 'Asia/Riyadh']]) {
      const w = wallClock(zonedToUtc(d, 9 * 60 + 30, tz), tz);
      expect(w).toMatchObject({ ymd: d, minutes: 570 });
    }
    expect(wallClock(new Date('2027-01-03T08:00:00Z'), 'Africa/Cairo').dow).toBe(0);
  });
});

describe('free slots (FR-BOOK-01/02)', () => {
  const base = Date.UTC(2027, 0, 3, 0, 0); // treat as local midnight
  const at = (m: number) => base + m * 60_000;
  const span = (a: number, b: number) => ({ start: at(a), end: at(b) });
  const q = (o: Partial<SlotQuery> = {}): SlotQuery => ({
    at, chairs: 1, chairBusy: [[]], durationMin: 30, stepMin: 15, bufferMin: 0, earliest: 0, latest: Infinity,
    dentists: [{ id: 'd1', name: 'A', hours: [{ from: 540, to: 720 }], busy: [] }], ...o,
  });
  const times = (s: { starts_at: string }[]) => s.map((x) => new Date(x.starts_at).getUTCHours() * 60 + new Date(x.starts_at).getUTCMinutes());

  it('steps through working hours and stops when the visit no longer fits', () => {
    const t = times(freeSlots(q()));
    expect(t[0]).toBe(540);
    expect(t.at(-1)).toBe(690); // 11:30 + 30 min = 12:00
    expect(t).toHaveLength(11);
  });
  it('skips the dentist\'s bookings and leaves', () => {
    const t = times(freeSlots(q({ dentists: [{ id: 'd1', name: 'A', hours: [{ from: 540, to: 720 }], busy: [span(600, 630)] }] })));
    expect(t).not.toContain(585); // 9:45–10:15 overlaps
    expect(t).not.toContain(600);
    expect(t).not.toContain(615);
    expect(t).toContain(570);
    expect(t).toContain(630);
  });
  it('keeps the buffer either side of other bookings', () => {
    const t = times(freeSlots(q({ bufferMin: 15, dentists: [{ id: 'd1', name: 'A', hours: [{ from: 540, to: 720 }], busy: [span(600, 630)] }] })));
    expect(t).not.toContain(570); // ends 10:00, buffer reaches 10:15
    expect(t).toContain(555);
    expect(t).not.toContain(630);
    expect(t).toContain(645);
  });
  it('needs a free chair', () => {
    expect(times(freeSlots(q({ chairBusy: [[span(540, 600)]] })))).not.toContain(570);
    const two = freeSlots(q({ chairs: 2, chairBusy: [[span(540, 600)], []] }));
    expect(two[0]).toMatchObject({ chair: 2 });
  });
  it('respects the notice period and the horizon', () => {
    expect(times(freeSlots(q({ earliest: at(660) })))[0]).toBe(660);
    expect(times(freeSlots(q({ latest: at(570) }))).at(-1)).toBe(570);
  });
  it('"any dentist" gives one entry per time', () => {
    const slots = freeSlots(q({ dentists: [
      { id: 'd1', name: 'A', hours: [{ from: 540, to: 600 }], busy: [] },
      { id: 'd2', name: 'B', hours: [{ from: 540, to: 600 }], busy: [] },
    ], chairs: 2, chairBusy: [[], []] }));
    expect(slots).toHaveLength(6);
    expect(firstPerTime(slots)).toHaveLength(3);
    expect(firstPerTime(slots)[0].dentist_name).toBe('A');
  });
});
