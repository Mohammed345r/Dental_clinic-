/** Subscription lifecycle — FRD 3.4. Pure state machine; the scheduler calls `advance`. */
export type SubState = 'trial' | 'active' | 'past_due' | 'suspended' | 'cancelled';

export interface SubSnapshot {
  state: SubState;
  trial_ends_at: Date | null;
  current_period_end: Date;
  past_due_since: Date | null;
  grace_days: number;
}

const DAY = 86_400_000;

/**
 * What the subscription becomes at `now` if nothing is paid. Renewal success is a
 * separate event (`renewed`). A trial that ends unpaid goes to past_due so it gets the
 * same grace period and banner as a failed renewal.
 */
export function advance(s: SubSnapshot, now: Date): Partial<SubSnapshot> | null {
  if (s.state === 'trial' && s.trial_ends_at && now >= s.trial_ends_at) {
    return { state: 'past_due', past_due_since: s.trial_ends_at };
  }
  if (s.state === 'active' && now >= s.current_period_end) {
    return { state: 'past_due', past_due_since: s.current_period_end };
  }
  if (s.state === 'past_due' && s.past_due_since && now.getTime() >= s.past_due_since.getTime() + s.grace_days * DAY) {
    return { state: 'suspended' };
  }
  return null;
}

/** What the clinic may do in each state (table in 3.4). */
export function accessFor(state: SubState): 'full' | 'read_only' | 'none' {
  switch (state) {
    case 'trial': case 'active': case 'past_due': return 'full';
    case 'suspended': return 'read_only';
    case 'cancelled': return 'none';
  }
}

export const CANCELLED_RETENTION_DAYS = 90;
