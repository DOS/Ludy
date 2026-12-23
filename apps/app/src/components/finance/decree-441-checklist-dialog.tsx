// SPDX-License-Identifier: AGPL-3.0-only
// Decree 441/2026/ND-CP CIT non-cash payment exception evidence checklist drawer and
// formula-injection-safe UTF-8 BOM CSV export helper (issue #12020, building on #11958).
// 100% deterministic, works with AI off, zero coworker chat controls, never auto-decides deductibility.
import { Link } from '@tanstack/react-router';
import { useId, useMemo, type ComponentProps } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  DECREE_441_FINDING_CODE_VALUES,
  type Decree441CategoryContract,
  type Decree441FindingCodeContract,
  type TaxRiskDecree441CandidateContract,
  type TaxRiskFindingContract,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { formatMoney } from '../../lib/format.ts';
import { MoneyText } from '../ui.tsx';

export const DECREE_441_FINDING_CODES: ReadonlySet<string> = new Set<string>(
  DECREE_441_FINDING_CODE_VALUES,
);

const RAW_UUID_RE = /^(?:(?:party|doc|voucher):)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEADING_FORMULA_RE = /^[\t\r\n]|^\s*[=+\-@]/;
const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';
const ACTION_LINK_CLASS =
  'inline-flex min-h-11 max-w-full items-center rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-link whitespace-normal break-words transition-colors motion-reduce:transition-none hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

const DECREE_441_VERIFY_LABEL_VI = 'Cần kế toán xác minh ngoại lệ Nghị định 441/2026/NĐ-CP';
const DECREE_441_VERIFY_LABEL_EN = 'Needs accountant verification under Decree 441/2026/ND-CP';

const PURCHASE_EVIDENCE_ITEMS_VI = [
  'Bảng kê 01/TNDN thu mua hàng hóa, dịch vụ không có hóa đơn có chữ ký người bán và đại diện doanh nghiệp',
  'Giấy tờ tùy thân (CCCD/CMND), xác nhận cư trú và tư cách người trực tiếp sản xuất nông sản hoặc hộ kinh doanh của người bán',
  'Phiếu chi tiền mặt có đầy đủ chữ ký, phê duyệt chi và chứng từ giao nhận hàng hóa',
] as const;

const PURCHASE_EVIDENCE_ITEMS_EN = [
  'Form 01/TNDN purchase list without invoices signed by the seller and company representative',
  'Seller ID (CCCD/CMND), residence confirmation, and direct agricultural producer or household business status',
  'Signed cash payment voucher, authorized disbursement approval, and goods delivery receipt',
] as const;

const PAYROLL_EVIDENCE_ITEMS_VI = [
  'Bảng thanh toán tiền lương, tiền thưởng bằng tiền mặt có đầy đủ chữ ký người nhận và phê duyệt',
  'Hồ sơ xác minh nơi làm việc hoặc nơi cư trú hiện tại của người lao động thuộc địa bàn kinh tế - xã hội khó khăn hoặc đặc biệt khó khăn',
  'Hợp đồng lao động, quy chế lương thưởng và phiếu chi tiền mặt có chữ ký hợp lệ',
] as const;

const PAYROLL_EVIDENCE_ITEMS_EN = [
  'Cash payroll or bonus disbursement sheet with recipient signatures and management approval',
  'Verification records confirming workplace or current residence in an eligible difficult or specially difficult socio-economic area',
  'Employment contract, compensation policy, and signed cash payment voucher',
] as const;

export function isDecree441FindingCode(code: string): code is Decree441FindingCodeContract {
  return DECREE_441_FINDING_CODES.has(code);
}

/**
 * Returns false only when the workspace explicitly runs a non-VN localization pack or country code.
 * Defaults to true when org metadata is not loaded yet so VN workspaces never flicker hidden.
 */
export function isVnOrgForDecree441(
  org: { localizationPack?: string | null | undefined; countryCode?: string | null | undefined } | null | undefined,
): boolean {
  const pack = org?.localizationPack?.trim().toLowerCase();
  if (pack && pack !== 'vn') return false;
  const country = org?.countryCode?.trim().toUpperCase();
  if (country && country !== 'VN') return false;
  return true;
}

function sanitizeDisplayField(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || RAW_UUID_RE.test(trimmed)) return fallback;
  return trimmed;
}

function canonicalVndDecimal(amount: string | null | undefined): string {
  if (!amount) return '0';
  try {
    return money(amount).abs().toFixed();
  } catch {
    return '0';
  }
}

/**
 * Escapes a single CSV cell per RFC 4180 and neutralizes spreadsheet formula injection
 * (`=`, `+`, `-`, `@`, `\t`, `\r`, `\n`, including leading whitespace before formula operators).
 */
export function escapeDecree441CsvCell(value: string | null | undefined): string {
  const raw = value ?? '';
  const safe = raw.length > 0 && LEADING_FORMULA_RE.test(raw) ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function categoryForDecree441FindingCode(
  code: Decree441FindingCodeContract,
): Decree441CategoryContract {
  return code === 'cit_decree441_cash_payroll_review'
    ? 'difficult_area_cash_payroll_bonus'
    : 'agricultural_or_01_tndn_cash_purchase';
}

function categoryLabel(category: Decree441CategoryContract, locale: 'vi' | 'en'): string {
  if (category === 'difficult_area_cash_payroll_bonus') {
    return locale === 'en'
      ? 'Difficult-area cash salary / bonus'
      : 'Chi lương, thưởng tiền mặt (địa bàn khó khăn)';
  }
  return locale === 'en'
    ? 'Agricultural / Form 01/TNDN cash purchase (>= 5M VND/day)'
    : 'Thu mua nông sản / bảng kê 01/TNDN tiền mặt (>= 5 triệu/ngày)';
}

function requiredEvidenceText(category: Decree441CategoryContract, locale: 'vi' | 'en'): string {
  if (category === 'difficult_area_cash_payroll_bonus') {
    return (locale === 'en' ? PAYROLL_EVIDENCE_ITEMS_EN : PAYROLL_EVIDENCE_ITEMS_VI).join('; ');
  }
  return (locale === 'en' ? PURCHASE_EVIDENCE_ITEMS_EN : PURCHASE_EVIDENCE_ITEMS_VI).join('; ');
}

export interface Decree441ReviewCsvRow {
  period: string;
  findingCode: Decree441FindingCodeContract;
  reference: string;
  transactionDate: string;
  counterparty: string;
  amountVnd: string;
  category: string;
  requiredEvidence: string;
  verificationStatus: string;
}

export interface BuildDecree441ReviewCsvInput {
  period: string;
  locale: 'vi' | 'en';
  findings: readonly TaxRiskFindingContract[];
  candidates?: readonly TaxRiskDecree441CandidateContract[] | undefined;
  truncated?: boolean | undefined;
}

/**
 * Resolves exportable Decree 441 review rows: uses per-transaction candidates when available,
 * and falls back cleanly to aggregate Pair 7 Decree 441 findings when candidate detail is omitted.
 */
export function resolveDecree441ReviewRows(
  input: BuildDecree441ReviewCsvInput,
): Decree441ReviewCsvRow[] {
  const { period, locale, findings, candidates } = input;
  const verifyStatus = locale === 'en' ? DECREE_441_VERIFY_LABEL_EN : DECREE_441_VERIFY_LABEL_VI;
  const unknownCounterparty = locale === 'en' ? 'Unassigned counterparty' : 'Chưa gắn đối tác';
  const rows: Decree441ReviewCsvRow[] = [];
  const coveredCodes = new Set<Decree441FindingCodeContract>();

  if (candidates && candidates.length > 0) {
    for (const c of candidates) {
      coveredCodes.add(c.findingCode);
      const fallbackRef = c.sourceKind === 'purchase_document' ? '01/TNDN' : 'PC';
      rows.push({
        period,
        findingCode: c.findingCode,
        reference: sanitizeDisplayField(c.reference, fallbackRef),
        transactionDate: c.transactionDate,
        counterparty: sanitizeDisplayField(c.counterparty, unknownCounterparty),
        amountVnd: canonicalVndDecimal(c.amount),
        category: categoryLabel(c.category, locale),
        requiredEvidence: requiredEvidenceText(c.category, locale),
        verificationStatus: verifyStatus,
      });
    }
  }

  for (const finding of findings) {
    if (!isDecree441FindingCode(finding.code)) continue;
    if (coveredCodes.has(finding.code)) continue;
    const category = categoryForDecree441FindingCode(finding.code);
    const aggregateRef =
      locale === 'en'
        ? `Period summary (${finding.count} items)`
        : `Tổng hợp kỳ (${finding.count} mục)`;
    rows.push({
      period,
      findingCode: finding.code,
      reference: aggregateRef,
      transactionDate: finding.asOfDate ?? period,
      counterparty: locale === 'en' ? 'Multiple counterparties (inspect vouchers)' : 'Nhiều đối tác (kiểm tra chứng từ)',
      amountVnd: canonicalVndDecimal(finding.amount),
      category: categoryLabel(category, locale),
      requiredEvidence: requiredEvidenceText(category, locale),
      verificationStatus: verifyStatus,
    });
  }

  return rows;
}

const CSV_HEADERS_VI = [
  'Kỳ kiểm tra',
  'Mã phát hiện',
  'Số chứng từ / tham chiếu',
  'Ngày chứng từ',
  'Đối tác / Người nhận',
  'Số tiền (VND)',
  'Phân loại ngoại lệ NĐ 441',
  'Hồ sơ chứng minh cần đối chiếu',
  'Trạng thái xác minh',
] as const;

const CSV_HEADERS_EN = [
  'Period',
  'Finding code',
  'Voucher / document ref',
  'Transaction date',
  'Counterparty',
  'Amount (VND)',
  'Decree 441 category',
  'Required supporting evidence',
  'Verification status',
] as const;

/**
 * Pure builder for a UTF-8 BOM, RFC-4180, spreadsheet formula-injection-safe CSV of
 * Decree 441/2026/ND-CP CIT non-cash exception candidates for accountant working papers.
 */
export function buildDecree441ReviewCsv(input: BuildDecree441ReviewCsvInput): string {
  const headers = input.locale === 'en' ? CSV_HEADERS_EN : CSV_HEADERS_VI;
  const rows = resolveDecree441ReviewRows(input);
  const lines: string[] = [headers.map(escapeDecree441CsvCell).join(',')];

  for (const row of rows) {
    lines.push(
      [
        row.period,
        row.findingCode,
        row.reference,
        row.transactionDate,
        row.counterparty,
        row.amountVnd,
        row.category,
        row.requiredEvidence,
        row.verificationStatus,
      ]
        .map(escapeDecree441CsvCell)
        .join(','),
    );
  }

  if (input.truncated) {
    const truncatedNotice =
      input.locale === 'en'
        ? 'PARTIAL SCAN: Exceeded 1,000-row scan cap; older period records were not scanned and must be reviewed manually.'
        : 'QUÉT CHƯA ĐỦ: Vượt giới hạn quét 1.000 chứng từ/kỳ; các chứng từ cũ hơn chưa được quét và cần kiểm tra thủ công.';
    lines.push(
      [input.period, 'decree441_scan_truncated', '', '', '', '', '', truncatedNotice, truncatedNotice]
        .map(escapeDecree441CsvCell)
        .join(','),
    );
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function downloadDecree441ReviewCsv(input: BuildDecree441ReviewCsvInput): void {
  const csv = buildDecree441ReviewCsv(input);
  const safePeriod = input.period.replace(/[^0-9A-Za-z_-]/g, '');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `decree-441-review-${safePeriod || 'period'}.csv`;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  }
}

interface ChecklistStepSpec {
  id: 'form01Tndn' | 'sellerIdResidence' | 'difficultArea' | 'signedCashVoucher';
  requiredFor: 'purchase' | 'payroll' | 'both';
}

const CHECKLIST_STEPS: readonly ChecklistStepSpec[] = [
  { id: 'form01Tndn', requiredFor: 'purchase' },
  { id: 'sellerIdResidence', requiredFor: 'purchase' },
  { id: 'difficultArea', requiredFor: 'payroll' },
  { id: 'signedCashVoucher', requiredFor: 'both' },
];

export interface Decree441ChecklistDialogProps {
  open: boolean;
  onClose: () => void;
  finding: TaxRiskFindingContract | null;
  candidates: readonly TaxRiskDecree441CandidateContract[];
  truncated?: boolean | undefined;
  period: string;
  slug: string;
  drawerId?: string | undefined;
  finalFocus?: ComponentProps<typeof SheetContent>['finalFocus'] | undefined;
  onExportCsv?: (() => void) | undefined;
  'data-testid'?: string | undefined;
}

export function Decree441ChecklistDialog({
  open,
  onClose,
  finding,
  candidates,
  truncated = false,
  period,
  slug,
  drawerId,
  finalFocus,
  onExportCsv,
  'data-testid': testId = 'decree441-checklist-drawer',
}: Decree441ChecklistDialogProps) {
  const t = useTranslations('riskControl.decree441Drawer');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const baseId = useId();
  const candidatesHeadingId = `${baseId}-candidates-heading`;

  const findingCode = finding && isDecree441FindingCode(finding.code) ? finding.code : null;
  const activeKind: 'purchase' | 'payroll' =
    findingCode === 'cit_decree441_cash_payroll_review' ? 'payroll' : 'purchase';

  const matchingCandidates = useMemo(() => {
    if (!findingCode) return [];
    return candidates.filter((c) => c.findingCode === findingCode);
  }, [candidates, findingCode]);

  const orderedSteps = useMemo(() => {
    const primary: ChecklistStepSpec[] = [];
    const secondary: ChecklistStepSpec[] = [];
    for (const step of CHECKLIST_STEPS) {
      if (step.requiredFor === 'both' || step.requiredFor === activeKind) {
        primary.push(step);
      } else {
        secondary.push(step);
      }
    }
    return [...primary, ...secondary];
  }, [activeKind]);

  const formattedTotal =
    finding?.amount !== null && finding?.amount !== undefined
      ? formatMoney(finding.amount, locale, 'VND')
      : null;

  return (
    <Sheet open={open && findingCode !== null} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        id={drawerId}
        closeLabel={t('closeDrawer')}
        {...(finalFocus === undefined ? {} : { finalFocus })}
        data-testid={testId}
        className="sm:max-w-xl"
      >
        {finding && findingCode ? (
          <>
            <SheetHeader>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge
                  variant="warning"
                  className={WRAP_BADGE_CLASS}
                  data-testid="decree441-drawer-verify-badge"
                >
                  {t('verifyBadge')}
                </Badge>
                <Badge variant="outline" className={WRAP_BADGE_CLASS}>
                  {t('periodCitationBadge', { period })}
                </Badge>
              </div>
              <SheetTitle data-testid="decree441-drawer-title">
                {activeKind === 'payroll' ? t('titlePayroll') : t('titlePurchase')}
              </SheetTitle>
              <SheetDescription data-testid="decree441-drawer-subtitle">
                {formattedTotal
                  ? t('subtitleWithAmount', { count: String(finding.count), amount: formattedTotal })
                  : t('subtitleCountOnly', { count: String(finding.count) })}
              </SheetDescription>
            </SheetHeader>

            <SheetBody className="space-y-4">
              <Alert
                className="border-warning/40 bg-warning/10 text-foreground"
                data-testid="decree441-drawer-disclaimer"
              >
                <AlertTitle>{t('disclaimerTitle')}</AlertTitle>
                <AlertDescription className="text-foreground">
                  {t('disclaimerBody')}
                </AlertDescription>
              </Alert>

              {truncated ? (
                <Alert
                  className="border-warning/40 bg-warning/10 text-foreground"
                  data-testid="decree441-drawer-truncated-warning"
                >
                  <AlertTitle>{t('truncatedTitle')}</AlertTitle>
                  <AlertDescription className="text-foreground">
                    {t('truncatedBody')}
                  </AlertDescription>
                </Alert>
              ) : null}

              <section className="space-y-2.5" data-testid="decree441-drawer-checklist">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-semibold text-foreground">{t('checklistHeading')}</h3>
                  <p className="text-xs text-muted-foreground">{t('checklistHint')}</p>
                </div>
                <ol className="space-y-2">
                  {orderedSteps.map((step, index) => {
                    const isRequired = step.requiredFor === 'both' || step.requiredFor === activeKind;
                    return (
                      <li
                        key={step.id}
                        className="rounded-lg border border-border bg-card p-3 space-y-1.5"
                        data-testid={`decree441-checklist-item-${step.id}`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <span className="text-xs font-semibold text-foreground">
                            {index + 1}. {t(`items.${step.id}.title`)}
                          </span>
                          <Badge
                            variant={isRequired ? 'warning' : 'secondary'}
                            className={WRAP_BADGE_CLASS}
                          >
                            {isRequired
                              ? t('itemRequiredBadge')
                              : step.requiredFor === 'purchase'
                                ? t('itemPurchaseOnlyBadge')
                                : t('itemPayrollOnlyBadge')}
                          </Badge>
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {t(`items.${step.id}.itemDetails`)}
                        </p>
                      </li>
                    );
                  })}
                </ol>
              </section>

              <section className="space-y-2" data-testid="decree441-drawer-candidates">
                <h3 id={candidatesHeadingId} className="text-sm font-semibold text-foreground">
                  {t('candidatesHeading', {
                    count: String(matchingCandidates.length > 0 ? matchingCandidates.length : finding.count),
                  })}
                </h3>

                {matchingCandidates.length > 0 ? (
                  <Table
                    container={{ tabIndex: 0, role: 'region', 'aria-labelledby': candidatesHeadingId }}
                    data-testid="decree441-drawer-candidates-table"
                  >
                    <TableCaption className="sr-only">
                      {t('candidatesHeading', { count: String(matchingCandidates.length) })}
                    </TableCaption>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('table.reference')}</TableHead>
                        <TableHead>{t('table.date')}</TableHead>
                        <TableHead>{t('table.counterparty')}</TableHead>
                        <TableHead className="text-right">{t('table.amount')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {matchingCandidates.map((candidate) => (
                        <TableRow key={`${candidate.sourceKind}:${candidate.id}`}>
                          <TableCell className="font-mono text-xs">
                            {sanitizeDisplayField(
                              candidate.reference,
                              candidate.sourceKind === 'purchase_document' ? '01/TNDN' : 'PC',
                            )}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-xs">
                            {candidate.transactionDate}
                          </TableCell>
                          <TableCell className="text-xs font-medium">
                            {sanitizeDisplayField(candidate.counterparty, t('unknownCounterparty'))}
                          </TableCell>
                          <TableCell className="text-right">
                            <MoneyText>{formatMoney(candidate.amount, locale, 'VND')}</MoneyText>
                            {candidate.triggerReason === 'same_day_total' ? (
                              <div className="text-xs text-muted-foreground">
                                {t('sameDayTotalHint', {
                                  total: formatMoney(candidate.groupDayTotal, locale, 'VND'),
                                })}
                              </div>
                            ) : null}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                ) : (
                  <div
                    className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
                    data-testid="decree441-drawer-aggregate-summary"
                  >
                    {t('aggregateFallbackBody', { count: String(finding.count) })}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {activeKind === 'purchase' ? (
                    <Link
                      to="/$slug/accounting/form-01-tndn"
                      params={{ slug }}
                      className={ACTION_LINK_CLASS}
                      data-testid="decree441-drawer-link-01-tndn"
                    >
                      {t('openForm01Tndn')}
                    </Link>
                  ) : null}
                  <Link
                    to="/$slug/vouchers"
                    params={{ slug }}
                    className={ACTION_LINK_CLASS}
                    data-testid="decree441-drawer-link-vouchers"
                  >
                    {t('openVouchers')}
                  </Link>
                </div>
              </section>
            </SheetBody>

            <SheetFooter>
              {onExportCsv ? (
                <Button
                  type="button"
                  variant="default"
                  className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                  onClick={onExportCsv}
                  data-testid="decree441-drawer-export-csv"
                >
                  {t('exportCsvAction')}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                onClick={onClose}
                data-testid="decree441-drawer-close-btn"
              >
                {t('closeDrawer')}
              </Button>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
