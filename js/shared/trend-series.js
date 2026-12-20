// Presentation-only aggregations; canonical transactions/projections stay unchanged.
const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
export function planActualTrendPoints(occurrences = [], { startDate, endDate } = {}) {
  const dates = new Map();
  const add = (date, field, value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || startDate && date < startDate || endDate && date > endDate) return;
    const point = dates.get(date) || { date, planned: 0, actual: 0 };
    point[field] += value; dates.set(date, point);
  };
  for (const occurrence of occurrences) {
    if (occurrence.excludeFromUnscopedTotals || occurrence.status === 'skipped') continue;
    const sign = Number(occurrence.transactionTypeId) === 1 ? 1 : Number(occurrence.transactionTypeId) === 2 ? -1 : 0;
    add(occurrence.plannedDate || occurrence.scheduledDate, 'planned', Math.abs(number(occurrence.plannedAmount)) * sign);
    if (occurrence.virtualBudget) {
      add(occurrence.actualDate || occurrence.scheduledDate, 'actual', number(occurrence.virtualActualAmount) * sign);
    } else if (occurrence.status === 'actual') {
      if (occurrence.lineItems?.length) {
        for (const line of occurrence.lineItems) add(line.date || occurrence.actualDate || occurrence.scheduledDate, 'actual', Math.abs(number(line.amount)) * sign);
      } else add(occurrence.actualDate || occurrence.scheduledDate, 'actual', Math.abs(number(occurrence.actualAmount)) * sign);
    }
  }
  if (dates.size && startDate && endDate) {
    const last = Date.parse(endDate);
    for (let day = Date.parse(startDate); day <= last; day += 86400000) add(new Date(day).toISOString().slice(0, 10), 'planned', 0);
  }
  return [...dates.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function projectionTrendPoints(rows = []) {
  const dates = new Map();
  for (const row of rows) {
    const date = typeof row.date === 'string' ? row.date.slice(0, 10) : row.date instanceof Date && !isNaN(row.date) ? row.date.toISOString().slice(0, 10) : '';
    if (!date) continue;
    const point = dates.get(date) || { date, balance: 0, income: 0, expenses: 0 };
    point.balance += number(row.balance);
    point.income += number(row.income);
    point.expenses -= Math.abs(number(row.expenses));
    dates.set(date, point);
  }
  return [...dates.values()].sort((a, b) => a.date.localeCompare(b.date));
}
