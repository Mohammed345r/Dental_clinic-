/** Treatment-plan money rules — FR-TPL-01/02/05. Amounts are in minor-safe 2-decimal numbers. */
export interface PlanItemMoney { fee: number; discount: number; status: string }

const r2 = (n: number) => Math.round(n * 100) / 100;

export function optionTotals(items: PlanItemMoney[]) {
  const live = items.filter((i) => i.status !== 'cancelled');
  const gross = r2(live.reduce((s, i) => s + i.fee, 0));
  const discount = r2(live.reduce((s, i) => s + i.discount, 0));
  const done = r2(live.filter((i) => i.status === 'done').reduce((s, i) => s + i.fee - i.discount, 0));
  return { gross, discount, net: r2(gross - discount), done };
}

/** A discount above the owner's limit (percent of the item fee) needs approval. */
export function discountNeedsApproval(fee: number, discount: number, limitPct: number): boolean {
  if (discount <= 0 || fee <= 0) return false;
  return (discount / fee) * 100 > limitPct + 1e-9;
}
