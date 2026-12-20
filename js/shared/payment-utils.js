// Recording money and completing a payment are independent. Missing completion
// metadata preserves the historical meaning of an actual: it is complete.
export const isPartialPayment = occurrence => occurrence?.status === 'actual' && occurrence.paymentComplete === false;
export function outstandingPayment(occurrence) {
  if (occurrence?.status === 'skipped') return 0;
  if (occurrence?.status === 'planned') return Math.abs(Number(occurrence.plannedAmount || 0));
  return isPartialPayment(occurrence)
    ? Math.max(0, Math.abs(Number(occurrence.plannedAmount || 0)) - Math.abs(Number(occurrence.actualAmount || 0))) : 0;
}
