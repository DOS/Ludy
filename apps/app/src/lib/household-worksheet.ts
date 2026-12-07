// SPDX-License-Identifier: AGPL-3.0-only
// The request that downloads a household return worksheet (#5324): the 01/CNKD and the 02/CNKD-TNCN-QTT files are asked for by POST, with the screen's own input as a JSON body, so the amounts and the split by trade the
// household typed never travel in a URL (an access log, a browser history or a proxy would keep them). The path carries nothing of the household.
type WorksheetPath = '/api/export/household-cnkd.xlsx' | '/api/export/household-qtt.xlsx';

/** Whether the quarter or month whose last day is `to` has not ended on `today` (both YYYY-MM-DD, today in Vietnam): the server refuses the 01/CNKD file then (HOUSEHOLD_CNKD_QUARTER_OPEN / HOUSEHOLD_CNKD_MONTH_OPEN, #3217, #6875) and the screen's figures are running ones. */
export const cnkdQuarterOpen = (to: string, today: string): boolean => today <= to;
export const cnkdPeriodOpen = cnkdQuarterOpen;

/** The day the 01/CNKD file of the period becomes available: the day after its last day (YYYY-MM-DD). */
export function cnkdAvailableFrom(to: string): string {
  const [y, m, d] = to.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** The quarter the 01/CNKD card opens on (#6872): the last quarter that has ended on `today` (Vietnam day), since the file of a quarter still running is refused (#3217) and the card should open on a file that can be made;
 * the running quarter is one tap away as a preview. Before the first quarter the rules cover (2026-Q1) there is no ended one to open on, so the card opens on the quarter of today. */
export function cnkdDefaultPeriod(today: string): { year: number; quarter: 1 | 2 | 3 | 4 } {
  const year = Number(today.slice(0, 4));
  const quarter = (Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1) as 1 | 2 | 3 | 4;
  const last = quarter === 1 ? { year: year - 1, quarter: 4 as const } : { year, quarter: (quarter - 1) as 1 | 2 | 3 };
  return last.year >= 2026 ? last : { year, quarter };
}

/** The month the 01/CNKD card selects when switching to monthly filing (#6875): the last month that has ended on `today` (Vietnam day), floored at 2026-01 while no month the rules cover has ended yet. */
export function cnkdDefaultMonth(today: string): { year: number; month: number } {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const last = month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
  return last.year >= 2026 ? last : { year, month };
}

/** The arguments of apiFetch for one worksheet file: the input is the same one the screen asks the query with. */
export function worksheetRequest(path: WorksheetPath, input: Record<string, unknown>): [string, RequestInit] {
  return [path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }];
}
