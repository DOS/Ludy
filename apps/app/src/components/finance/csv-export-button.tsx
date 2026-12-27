// SPDX-License-Identifier: AGPL-3.0-only
// A CSV export button that says so when the browser could not save the file (#12743).
import { useState } from 'react';
import { Button } from '@ludy/ui/components/button';
import { downloadRecurringSalesInvoicesCsv as downloadCsv } from '../../lib/recurring-sales-invoices-csv.ts';
import { ErrorText } from '../ui.tsx';

export function CsvExportButton({
  label,
  ariaLabel,
  errorText,
  build,
  disabled = false,
  testId,
}: {
  label: string;
  /** Starts with `label` word for word (WCAG 2.5.3). */
  ariaLabel: string;
  errorText: string;
  build: () => { filename: string; csv: string };
  disabled?: boolean | undefined;
  testId: string;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => {
          try {
            const { filename, csv } = build();
            setFailed(!downloadCsv(filename, csv));
          } catch {
            setFailed(true);
          }
        }}
        data-testid={testId}
      >
        {label}
      </Button>
      {failed && <ErrorText>{errorText}</ErrorText>}
    </>
  );
}
