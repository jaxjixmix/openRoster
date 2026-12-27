import type { Employee, PayRate } from "./types";

// Hourly rate in force on a day, matching rateOn in pb_hooks/lib.js. Salaried people cost 0 per hour.
export function hourlyRateOn(rates: PayRate[] | undefined, employee: Pick<Employee, "pay_type" | "pay_rate"> | undefined, day: string): number {
  let source: Pick<Employee, "pay_type" | "pay_rate"> | undefined = rates?.[0] || employee;
  for (const row of rates || []) if (row.effective_from.slice(0, 10) <= day.slice(0, 10)) source = row;
  return !source || source.pay_type === "salary" ? 0 : source.pay_rate || 0;
}
