// SPDX-License-Identifier: AGPL-3.0-only
// Read-only suggestion banner rendered under an open bank statement line when an internal bank-to-bank transfer
// pair (same amount, opposite sign, two own bank accounts of the same entity, <= 2 days apart) or a cash deposit /
// withdrawal (111 <-> 112) is detected (#6764). Never auto-posts: prepares one voucher proposal for human approval.
import { useTranslations } from 'use-intl';
import type { BankCashTransferCandidate, BankInternalTransferCandidate, BankInternalTransferMatch, BankLine } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { useFormat } from '../i18n/provider.tsx';

export function BankInternalTransferLine({
  line,
  match,
  isInternational = false,
  onPreparePair,
  onPrepareCash,
}: {
  line: BankLine;
  match: BankInternalTransferMatch | undefined;
  isInternational?: boolean | undefined;
  onPreparePair: (line: BankLine, candidate: BankInternalTransferCandidate) => void;
  onPrepareCash: (line: BankLine, candidate: BankCashTransferCandidate) => void;
}) {
  const t = useTranslations('bank.internalTransfer');
  const tIntl = useTranslations('bank.intl');
  const f = useFormat();

  if (!match || (match.pairs.length === 0 && match.cashTransfer === null)) return null;

  return (
    <ul className="mt-1 space-y-1.5" data-testid="bank-internal-transfer-list">
      {match.pairs.map((pair) => (
        <li
          key={pair.counterBankLineId}
          className="rounded-md border border-border p-2 text-xs"
          data-testid="bank-internal-transfer-pair"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{t('badge')}</Badge>
            <span className="font-medium text-foreground">
              {t('pairSummary', {
                account: pair.counterBankAccount,
                name: pair.counterBankAccountName,
                date: f.date(pair.counterDate),
                amount: f.money(pair.amount),
              })}
            </span>
          </div>
          <p className="mt-1 text-muted-foreground">{t('settlesBoth')}</p>
          <div className="mt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="pointer-coarse:min-h-11"
              onClick={() => onPreparePair(line, pair)}
              data-testid="bank-internal-transfer-prepare"
            >
              {t('preparePair')}
            </Button>
          </div>
        </li>
      ))}
      {match.cashTransfer ? (
        <li className="rounded-md border border-border p-2 text-xs" data-testid="bank-cash-transfer-hint">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">
              {match.cashTransfer.kind === 'cash_deposit'
                ? isInternational
                  ? tIntl('cashDepositBadge')
                  : t('cashDepositBadge')
                : isInternational
                  ? tIntl('cashWithdrawalBadge')
                  : t('cashWithdrawalBadge')}
            </Badge>
            <span className="font-medium text-foreground">
              {t('cashSummary', {
                account: match.cashTransfer.counterAccount,
                name: match.cashTransfer.counterAccountName,
                amount: f.money(match.cashTransfer.amount),
              })}
            </span>
          </div>
          <div className="mt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="pointer-coarse:min-h-11"
              onClick={() => {
                if (match.cashTransfer) onPrepareCash(line, match.cashTransfer);
              }}
              data-testid="bank-cash-transfer-prepare"
            >
              {t('prepareCash', { account: match.cashTransfer.counterAccount })}
            </Button>
          </div>
        </li>
      ) : null}
    </ul>
  );
}
