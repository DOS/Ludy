// SPDX-License-Identifier: AGPL-3.0-only
// External Collaborator (CTV / KOC) Affiliate Tracking Links and Monthly Commission Statements workspace (/$slug/affiliates, #12847, Wave I3).
// - Strictly single-level CTV/KOC model (zero MLM tiers).
// - Works 100% with AI off and zero setup: register CTV, copy share/QR links (/p/<slug>?ctv=<code>, /q/<code>),
//   inspect append-only accrual/clawback/settlement ledger, export monthly CSV statement, and lock monthly payouts
//   with human confirmation (CRM-side tracking only; never auto-posts Finance journal vouchers).
// - Optional metered AI coworkers (ZERO coworker chat drawers or "Hoi Dy"/"Hoi Uy"):
//   - Uy drafts monthly CTV promo-kit posts/captions (draft-only; deterministic fallback when AI off).
//   - Dy drafts monthly settlement summary emails with clawback/anomaly highlights for human-approved R2 send.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  AFFILIATE_CODE_PATTERN,
  AFFILIATE_LANDING_SLUG_PATTERN,
  AFFILIATE_NOTE_MAX,
  AFFILIATE_PAYOUT_REF_MAX,
  AFFILIATE_QR_CODE_PATTERN,
  currentVietnamMonth,
  normalizeAffiliateCode,
  type AffiliateMonthlyPartnerRow,
  type AffiliatePartnerStatus,
  type AffiliatePartnerView,
  type AffiliatePromoKitDraftResult,
  type AffiliateRateKind,
  type AffiliateSettlementDraftResult,
  type PartyChoice,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';
import { PartyPicker } from '../components/deal-form.tsx';
import {
  CodeText,
  DataTable,
  Empty,
  ErrorText,
  Field,
  LoadError,
  MoneyText,
  PageHeader,
  ScreenTitle,
  TableSkeleton,
} from '../components/ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { serverOrigin } from '../lib/api-base.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDateTime, formatMoney } from '../lib/format.ts';
import { parseMoneyInput } from '../lib/money-input.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type WorkspaceTab = 'partners' | 'statements';

function invalidateAffiliates(): void {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.affiliates.key() });
}

function isPositiveAmount(raw: string): boolean {
  try {
    return new Decimal(raw).greaterThan(0);
  } catch {
    return false;
  }
}

function isNegativeAmount(raw: string): boolean {
  try {
    return new Decimal(raw).lessThan(0);
  } catch {
    return false;
  }
}

function parseAffiliateRateInput(raw: string, rateKind: AffiliateRateKind): string | null {
  const s = raw.trim().replace(/\s+/g, '');
  if (s === '') return null;
  if (rateKind === 'percent') {
    const normalized = s.includes(',') && !s.includes('.') ? s.replace(',', '.') : s;
    if (!/^\d+(?:\.\d{1,4})?$/.test(normalized)) return null;
    try {
      const d = new Decimal(normalized);
      return d.greaterThan(0) && d.lessThanOrEqualTo(100) ? d.toFixed() : null;
    } catch {
      return null;
    }
  }
  // fixed_vnd: preserve canonical decimal strings up to 4 fractional digits (e.g. "50000.125", "1.125")
  // losslessly on round-trip, and fall back to parseMoneyInput for grouped values (e.g. "1.000.000", "50,000").
  if (/^\d+(?:\.\d{1,4})?$/.test(s)) {
    try {
      const d = new Decimal(s);
      return d.greaterThan(0) ? d.toFixed() : null;
    } catch {
      return null;
    }
  }
  const parsed = parseMoneyInput(s);
  if (!parsed) return null;
  try {
    const d = new Decimal(parsed);
    return d.greaterThan(0) ? d.toFixed() : null;
  } catch {
    return null;
  }
}

function downloadTextFile(filename: string, content: string, mime = 'text/csv;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function AffiliatesPage() {
  const { slug } = useParams({ from: '/$slug/affiliates' });
  const t = useTranslations('affiliates');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const role = orgQuery.data?.role ?? 'viewer';
  const canEdit = role === 'owner' || role === 'admin' || role === 'member';
  const canManage = role === 'owner' || role === 'admin';

  const [tab, setTab] = useState<WorkspaceTab>('partners');
  const [statusFilter, setStatusFilter] = useState<'all' | AffiliatePartnerStatus>('all');
  const [search, setSearch] = useState('');
  const [statementMonth, setStatementMonth] = useState<string>(() => currentVietnamMonth());
  const [actionError, setActionError] = useState<string | null>(null);

  // Register partner dialog.
  const [registerOpen, setRegisterOpen] = useState(false);
  const [regParty, setRegParty] = useState<PartyChoice | null>(null);
  const [regCode, setRegCode] = useState('');
  const [regRateKind, setRegRateKind] = useState<AffiliateRateKind>('percent');
  const [regRateValue, setRegRateValue] = useState('10');
  const [regLandingSlug, setRegLandingSlug] = useState('');
  const [regQrCode, setRegQrCode] = useState('');
  const [regNote, setRegNote] = useState('');
  const [regFinanceNote, setRegFinanceNote] = useState('');
  const [regError, setRegError] = useState<string | null>(null);

  // Edit partner dialog.
  const [editPartner, setEditPartner] = useState<AffiliatePartnerView | null>(null);
  const [editRateKind, setEditRateKind] = useState<AffiliateRateKind>('percent');
  const [editRateValue, setEditRateValue] = useState('');
  const [editLandingSlug, setEditLandingSlug] = useState('');
  const [editQrCode, setEditQrCode] = useState('');
  const [editNote, setEditNote] = useState('');
  const [editFinanceNote, setEditFinanceNote] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  // Partner ledger detail dialog.
  const [ledgerPartner, setLedgerPartner] = useState<AffiliatePartnerView | null>(null);

  // Manual order attribution dialog.
  const [attrOpen, setAttrOpen] = useState(false);
  const [attrOrderId, setAttrOrderId] = useState('');
  const [attrPartnerId, setAttrPartnerId] = useState('');
  const [attrError, setAttrError] = useState<string | null>(null);

  // Settle month dialog.
  const [settleRow, setSettleRow] = useState<AffiliateMonthlyPartnerRow | null>(null);
  const [settlePayoutRef, setSettlePayoutRef] = useState('');
  const [settleFinanceNote, setSettleFinanceNote] = useState('');
  const [settleNote, setSettleNote] = useState('');
  const [settleError, setSettleError] = useState<string | null>(null);

  // Uy monthly CTV promo-kit draft dialog.
  const [promoOpen, setPromoOpen] = useState(false);
  const [promoPartnerId, setPromoPartnerId] = useState<string>('');
  const [promoOfferFocus, setPromoOfferFocus] = useState('');
  const [promoDraft, setPromoDraft] = useState<AffiliatePromoKitDraftResult | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);

  // Dy monthly settlement notice draft + R2 send dialog.
  const [noticeRow, setNoticeRow] = useState<AffiliateMonthlyPartnerRow | null>(null);
  const [noticeDraft, setNoticeDraft] = useState<AffiliateSettlementDraftResult | null>(null);
  const [noticeSubject, setNoticeSubject] = useState('');
  const [noticeBody, setNoticeBody] = useState('');
  const [noticeError, setNoticeError] = useState<string | null>(null);
  const noticeRequestSeqRef = useRef(0);
  const activeNoticeKeyRef = useRef<string | null>(null);

  const partnersQuery = useQuery(
    orpc.crm.affiliates.partnerList.queryOptions({
      input: {
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
        ...(search.trim() !== '' ? { search: search.trim() } : {}),
      },
    }),
  );

  const statementQuery = useQuery({
    ...orpc.crm.affiliates.monthlyStatement.queryOptions({
      input: { statementMonth },
    }),
    enabled: tab === 'statements',
  });

  const partnerDetailQuery = useQuery({
    ...orpc.crm.affiliates.partnerGet.queryOptions({
      input: { affiliatePartnerId: ledgerPartner?.id ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: ledgerPartner !== null,
  });

  const registerMutation = useMutation({
    mutationFn: () => {
      if (!regParty) throw new Error(t('validation.partyRequired'));
      const code = normalizeAffiliateCode(regCode);
      if (!AFFILIATE_CODE_PATTERN.test(code)) throw new Error(t('validation.codeInvalid'));
      const rateVal = parseAffiliateRateInput(regRateValue, regRateKind);
      if (!rateVal) throw new Error(t('validation.rateInvalid'));
      const slugVal = regLandingSlug.trim().toLowerCase();
      if (slugVal !== '' && !AFFILIATE_LANDING_SLUG_PATTERN.test(slugVal)) {
        throw new Error(t('validation.landingSlugInvalid'));
      }
      const qrVal = regQrCode.trim();
      if (qrVal !== '' && !AFFILIATE_QR_CODE_PATTERN.test(qrVal)) {
        throw new Error(t('validation.qrCodeInvalid'));
      }
      return client.crm.affiliates.partnerRegister({
        partyId: regParty.id,
        code,
        rateKind: regRateKind,
        rateValue: rateVal,
        ...(slugVal !== '' ? { defaultLandingSlug: slugVal } : {}),
        ...(qrVal !== '' ? { campaignQrCode: qrVal } : {}),
        ...(regNote.trim() !== '' ? { note: regNote.trim() } : {}),
        ...(regFinanceNote.trim() !== '' ? { financeHandoffNote: regFinanceNote.trim() } : {}),
      });
    },
    onSuccess: () => {
      setRegError(null);
      setRegisterOpen(false);
      invalidateAffiliates();
      toast(t('toast.registered'), 'success');
    },
    onError: (err) => setRegError(errorMessage(err)),
  });

  const updateMutation = useMutation({
    mutationFn: () => {
      if (!editPartner) throw new Error('missing partner');
      const rateVal = parseAffiliateRateInput(editRateValue, editRateKind);
      if (!rateVal) throw new Error(t('validation.rateInvalid'));
      const slugVal = editLandingSlug.trim().toLowerCase();
      if (slugVal !== '' && !AFFILIATE_LANDING_SLUG_PATTERN.test(slugVal)) {
        throw new Error(t('validation.landingSlugInvalid'));
      }
      const qrVal = editQrCode.trim();
      if (qrVal !== '' && !AFFILIATE_QR_CODE_PATTERN.test(qrVal)) {
        throw new Error(t('validation.qrCodeInvalid'));
      }
      return client.crm.affiliates.partnerUpdate({
        affiliatePartnerId: editPartner.id,
        rateKind: editRateKind,
        rateValue: rateVal,
        defaultLandingSlug: slugVal !== '' ? slugVal : null,
        campaignQrCode: qrVal !== '' ? qrVal : null,
        note: editNote.trim() !== '' ? editNote.trim() : null,
        financeHandoffNote: editFinanceNote.trim() !== '' ? editFinanceNote.trim() : null,
      });
    },
    onSuccess: () => {
      setEditError(null);
      setEditPartner(null);
      invalidateAffiliates();
      toast(t('toast.updated'), 'success');
    },
    onError: (err) => setEditError(errorMessage(err)),
  });

  const statusMutation = useMutation({
    mutationFn: (vars: { id: string; status: AffiliatePartnerStatus }) =>
      client.crm.affiliates.partnerSetStatus({ affiliatePartnerId: vars.id, status: vars.status }),
    onSuccess: (_res, vars) => {
      setActionError(null);
      invalidateAffiliates();
      toast(vars.status === 'paused' ? t('toast.paused') : t('toast.resumed'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const attributeOrderMutation = useMutation({
    mutationFn: () => {
      if (!attrPartnerId) throw new Error(t('validation.partnerRequired'));
      const trimmedOrderId = attrOrderId.trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmedOrderId)) {
        throw new Error(t('validation.orderIdInvalid'));
      }
      return client.crm.affiliates.attributeOrder({
        salesOrderId: trimmedOrderId,
        affiliatePartnerId: attrPartnerId,
      });
    },
    onSuccess: () => {
      setAttrError(null);
      setAttrOpen(false);
      setAttrOrderId('');
      invalidateAffiliates();
      toast(t('toast.orderAttributed'), 'success');
    },
    onError: (err) => setAttrError(errorMessage(err)),
  });

  const settleMutation = useMutation({
    mutationFn: () => {
      if (!settleRow) throw new Error('missing row');
      if (settlePayoutRef.trim() === '') throw new Error(t('validation.payoutRefRequired'));
      return client.crm.affiliates.settleMonth({
        affiliatePartnerId: settleRow.affiliatePartnerId,
        statementMonth: settleRow.statementMonth,
        expectedNetPayableVnd: settleRow.netPayableVnd,
        payoutRef: settlePayoutRef.trim(),
        ...(settleFinanceNote.trim() !== '' ? { financeHandoffNote: settleFinanceNote.trim() } : {}),
        ...(settleNote.trim() !== '' ? { note: settleNote.trim() } : {}),
      });
    },
    onSuccess: () => {
      setSettleError(null);
      setSettleRow(null);
      setSettlePayoutRef('');
      setSettleFinanceNote('');
      setSettleNote('');
      invalidateAffiliates();
      toast(t('toast.settled'), 'success');
    },
    onError: (err) => setSettleError(errorMessage(err)),
  });

  const exportCsvMutation = useMutation({
    mutationFn: () => client.crm.affiliates.statementCsv({ statementMonth }),
    onSuccess: (res) => {
      downloadTextFile(res.filename, res.csv);
      toast(t('toast.csvExported', { count: String(res.rowCount) }), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const draftPromoMutation = useMutation({
    mutationFn: () =>
      client.crm.affiliates.draftPromoKit({
        statementMonth,
        ...(promoPartnerId !== '' ? { affiliatePartnerId: promoPartnerId } : {}),
        ...(promoOfferFocus.trim() !== '' ? { offerFocus: promoOfferFocus.trim() } : {}),
        locale,
      }),
    onSuccess: (res) => {
      setPromoError(null);
      setPromoDraft(res);
    },
    onError: (err) => setPromoError(errorMessage(err)),
  });

  const closeNoticeDialog = () => {
    noticeRequestSeqRef.current += 1;
    activeNoticeKeyRef.current = null;
    setNoticeRow(null);
    setNoticeDraft(null);
    setNoticeSubject('');
    setNoticeBody('');
    setNoticeError(null);
  };

  const draftNoticeMutation = useMutation({
    mutationFn: ({ partnerId, month }: { partnerId: string; month: string; seq: number }) =>
      client.crm.affiliates.draftSettlementNotice({
        affiliatePartnerId: partnerId,
        statementMonth: month,
        locale,
      }),
    onSuccess: (res, vars) => {
      const key = `${vars.partnerId}:${vars.month}`;
      if (vars.seq !== noticeRequestSeqRef.current || activeNoticeKeyRef.current !== key) return;
      setNoticeError(null);
      setNoticeDraft(res);
      setNoticeSubject(res.subject);
      setNoticeBody(res.body);
    },
    onError: (err, vars) => {
      const key = `${vars.partnerId}:${vars.month}`;
      if (vars.seq !== noticeRequestSeqRef.current || activeNoticeKeyRef.current !== key) return;
      setNoticeError(errorMessage(err));
    },
  });

  const sendNoticeMutation = useMutation({
    mutationFn: () => {
      if (!noticeRow || !noticeDraft) throw new Error('missing draft');
      return client.crm.affiliates.sendSettlementNotice({
        affiliatePartnerId: noticeRow.affiliatePartnerId,
        statementMonth: noticeRow.statementMonth,
        locale,
        expectedNetPayableVnd: noticeDraft.netPayableVnd,
        expectedSettled: noticeDraft.settled,
        ...(noticeSubject.trim() !== '' ? { subject: noticeSubject.trim() } : {}),
        ...(noticeBody.trim() !== '' ? { body: noticeBody.trim() } : {}),
      });
    },
    onSuccess: () => {
      closeNoticeDialog();
      invalidateAffiliates();
      toast(t('toast.noticeSent'), 'success');
    },
    onError: (err) => setNoticeError(errorMessage(err)),
  });

  const openRegisterDialog = () => {
    setRegParty(null);
    setRegCode('');
    setRegRateKind('percent');
    setRegRateValue('10');
    setRegLandingSlug('');
    setRegQrCode('');
    setRegNote('');
    setRegFinanceNote('');
    setRegError(null);
    setRegisterOpen(true);
  };

  const openEditDialog = (partner: AffiliatePartnerView) => {
    setEditPartner(partner);
    setEditRateKind(partner.rateKind);
    setEditRateValue(partner.rateValue);
    setEditLandingSlug(partner.defaultLandingSlug ?? '');
    setEditQrCode(partner.campaignQrCode ?? '');
    setEditNote(partner.note ?? '');
    setEditFinanceNote(partner.financeHandoffNote ?? '');
    setEditError(null);
  };

  const openNoticeDialog = (row: AffiliateMonthlyPartnerRow) => {
    const seq = noticeRequestSeqRef.current + 1;
    noticeRequestSeqRef.current = seq;
    activeNoticeKeyRef.current = `${row.affiliatePartnerId}:${row.statementMonth}`;
    setNoticeRow(row);
    setNoticeDraft(null);
    setNoticeSubject('');
    setNoticeBody('');
    setNoticeError(null);
    draftNoticeMutation.mutate({ partnerId: row.affiliatePartnerId, month: row.statementMonth, seq });
  };

  const handleCopyPath = async (path: string, kind: 'share' | 'qr' | 'code') => {
    const text = kind === 'code' ? path : `${serverOrigin()}${path.startsWith('/') ? path : `/${path}`}`;
    const ok = await copyTextToClipboard(text);
    toast(
      ok
        ? kind === 'code'
          ? t('toast.codeCopied')
          : t('toast.linkCopied')
        : t('toast.copyFailed'),
      ok ? 'success' : 'error',
    );
  };

  const partners = partnersQuery.data?.partners ?? [];
  const activeCount = partnersQuery.data?.activeCount ?? 0;
  const pausedCount = partnersQuery.data?.pausedCount ?? 0;
  const totalOutstandingVnd = partnersQuery.data?.totalOutstandingVnd ?? '0';

  const statement = statementQuery.data;
  const statementRows = statement?.rows ?? [];
  const statementEntries = statement?.entries ?? [];

  return (
    <div className="space-y-6" data-testid="affiliates-page">
      <ScreenTitle name={t('title')} />
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => {
                  setPromoPartnerId('');
                  setPromoDraft(null);
                  setPromoError(null);
                  setPromoOpen(true);
                }}
                data-testid="affiliates-promo-kit-btn"
              >
                {t('actions.draftPromoKit')}
              </Button>
            )}
            {canManage && partners.some((p) => p.status === 'active') && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => {
                  setAttrPartnerId(partners.find((p) => p.status === 'active')?.id ?? '');
                  setAttrOrderId('');
                  setAttrError(null);
                  setAttrOpen(true);
                }}
                data-testid="affiliates-attribute-order-btn"
              >
                {t('actions.attributeOrder')}
              </Button>
            )}
            {canManage && (
              <Button
                type="button"
                size="sm"
                className={PHONE_TARGET}
                onClick={openRegisterDialog}
                data-testid="affiliates-register-btn"
              >
                {t('actions.register')}
              </Button>
            )}
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('tabs.ariaLabel')}>
        <Button
          type="button"
          size="sm"
          variant={tab === 'partners' ? 'default' : 'outline'}
          aria-pressed={tab === 'partners'}
          className={PHONE_TARGET}
          onClick={() => setTab('partners')}
          data-testid="affiliates-tab-partners"
        >
          {t('tabs.partners')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={tab === 'statements' ? 'default' : 'outline'}
          aria-pressed={tab === 'statements'}
          className={PHONE_TARGET}
          onClick={() => setTab('statements')}
          data-testid="affiliates-tab-statements"
        >
          {t('tabs.statements')}
        </Button>
      </div>

      {actionError && <ErrorText>{actionError}</ErrorText>}

      {tab === 'partners' ? (
        <div className="space-y-4">
          <StatStrip columns={3}>
            <StatCard label={t('stats.activePartners')} value={String(activeCount)} />
            <StatCard label={t('stats.pausedPartners')} value={String(pausedCount)} />
            <StatCard label={t('stats.totalOutstanding')} value={formatMoney(totalOutstandingVnd, locale, 'VND')} />
          </StatStrip>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filters.statusLabel')}>
              {(['all', 'active', 'paused'] as const).map((st) => (
                <Button
                  key={st}
                  type="button"
                  size="sm"
                  variant={statusFilter === st ? 'default' : 'outline'}
                  aria-pressed={statusFilter === st}
                  className={PHONE_TARGET}
                  onClick={() => setStatusFilter(st)}
                  data-testid={`affiliates-status-${st}`}
                >
                  {t(`filters.status.${st}`)}
                </Button>
              ))}
            </div>

            <Input
              type="search"
              className="w-full sm:w-64"
              placeholder={t('filters.searchPlaceholder')}
              aria-label={t('filters.searchPlaceholder')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-testid="affiliates-search"
            />
          </div>

          {partnersQuery.isLoading ? (
            <TableSkeleton columns={5} rows={4} />
          ) : partnersQuery.error ? (
            <LoadError
              error={partnersQuery.error}
              refetch={partnersQuery.refetch}
              isFetching={partnersQuery.isFetching}
            />
          ) : partners.length === 0 ? (
            <Empty
              title={t('emptyTitle')}
              hint={t('emptyHint')}
              action={
                canManage ? (
                  <Button type="button" size="sm" className={PHONE_TARGET} onClick={openRegisterDialog}>
                    {t('actions.register')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <DataTable
              head={[
                t('columns.partner'),
                t('columns.rate'),
                t('columns.links'),
                t('columns.balance'),
                t('columns.actions'),
              ]}
              stacked
            >
              {partners.map((partner) => (
                <TableRow key={partner.id} data-testid="affiliate-partner-row">
                  <TableCell data-label={t('columns.partner')} className="text-sm">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <CodeText>{partner.code}</CodeText>
                        <Badge variant={partner.status === 'active' ? 'success' : 'outline'}>
                          {t(`status.${partner.status}`)}
                        </Badge>
                      </div>
                      <Link
                        to="/$slug/contacts/$contactId"
                        params={{ slug, contactId: partner.partyId }}
                        className="block text-sm font-medium text-foreground hover:underline"
                      >
                        {partner.partyName}
                      </Link>
                      {partner.partyEmail && (
                        <p className="text-xs text-muted-foreground">{partner.partyEmail}</p>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('columns.rate')} className="text-sm tabular-nums">
                    {partner.rateKind === 'percent'
                      ? t('ratePercent', { value: partner.rateValue })
                      : t('rateFixedVnd', { amount: formatMoney(partner.rateValue, locale, 'VND') })}
                  </TableCell>
                  <TableCell data-label={t('columns.links')} className="text-sm">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        onClick={() => void handleCopyPath(partner.code, 'code')}
                        data-testid="affiliate-copy-code-btn"
                      >
                        {t('actions.copyCode')}
                      </Button>
                      {partner.sharePath && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => void handleCopyPath(partner.sharePath!, 'share')}
                          data-testid="affiliate-copy-share-btn"
                        >
                          {t('actions.copyShareLink')}
                        </Button>
                      )}
                      {partner.qrPath && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          onClick={() => void handleCopyPath(partner.qrPath!, 'qr')}
                          data-testid="affiliate-copy-qr-btn"
                        >
                          {t('actions.copyQrLink')}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('columns.balance')} className="text-sm">
                    <div className="space-y-0.5 tabular-nums">
                      <MoneyText className="font-semibold text-foreground">
                        {formatMoney(partner.outstandingVnd, locale, 'VND')}
                      </MoneyText>
                      <p className="text-xs text-muted-foreground">
                        {t('partnerOrdersAndNet', {
                          orders: String(partner.lifetimeOrders),
                          net: formatMoney(partner.lifetimeNetEarnedVnd, locale, 'VND'),
                        })}
                      </p>
                    </div>
                  </TableCell>
                  <TableCell data-label={t('columns.actions')} className="text-sm">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        onClick={() => setLedgerPartner(partner)}
                        data-testid="affiliate-ledger-btn"
                      >
                        {t('actions.ledger')}
                      </Button>
                      {canEdit && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          onClick={() => {
                            setPromoPartnerId(partner.id);
                            setPromoDraft(null);
                            setPromoError(null);
                            setPromoOpen(true);
                          }}
                          data-testid="affiliate-partner-promo-btn"
                        >
                          {t('actions.promoKitShort')}
                        </Button>
                      )}
                      {canManage && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            onClick={() => openEditDialog(partner)}
                            data-testid="affiliate-edit-btn"
                          >
                            {t('actions.edit')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className={PHONE_TARGET}
                            loading={statusMutation.isPending && statusMutation.variables?.id === partner.id}
                            onClick={() =>
                              statusMutation.mutate({
                                id: partner.id,
                                status: partner.status === 'active' ? 'paused' : 'active',
                              })
                            }
                            data-testid="affiliate-toggle-status-btn"
                          >
                            {partner.status === 'active' ? t('actions.pause') : t('actions.resume')}
                          </Button>
                        </>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="space-y-1">
              <Label htmlFor="affiliate-statement-month">{t('statement.monthLabel')}</Label>
              <Input
                id="affiliate-statement-month"
                type="month"
                className="w-48"
                value={statementMonth}
                onChange={(e) => {
                  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(e.target.value)) {
                    setStatementMonth(e.target.value);
                  }
                }}
                data-testid="affiliates-statement-month"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs text-muted-foreground">{t('statement.crmOnlyNote')}</p>
              {canManage && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={exportCsvMutation.isPending}
                  onClick={() => exportCsvMutation.mutate()}
                  data-testid="affiliates-export-csv-btn"
                >
                  {t('actions.exportCsv')}
                </Button>
              )}
            </div>
          </div>

          <StatStrip columns={4}>
            <StatCard
              label={t('statement.totalNetPayable')}
              value={formatMoney(statement?.totals.netPayableVnd ?? '0', locale, 'VND')}
            />
            <StatCard
              label={t('statement.totalAccrued')}
              value={formatMoney(statement?.totals.accruedVnd ?? '0', locale, 'VND')}
            />
            <StatCard
              label={t('statement.totalClawback')}
              value={formatMoney(statement?.totals.clawbackVnd ?? '0', locale, 'VND')}
            />
            <StatCard
              label={t('statement.totalSettled')}
              value={formatMoney(statement?.totals.settledVnd ?? '0', locale, 'VND')}
            />
          </StatStrip>

          {statementQuery.isLoading ? (
            <TableSkeleton columns={6} rows={4} />
          ) : statementQuery.error ? (
            <LoadError
              error={statementQuery.error}
              refetch={statementQuery.refetch}
              isFetching={statementQuery.isFetching}
            />
          ) : statementRows.length === 0 ? (
            <Empty title={t('statement.emptyTitle')} hint={t('statement.emptyHint', { month: statementMonth })} />
          ) : (
            <DataTable
              head={[
                t('columns.partner'),
                t('statement.ordersCol'),
                t('statement.accruedCol'),
                t('statement.clawbackCol'),
                t('statement.netPayableCol'),
                t('columns.actions'),
              ]}
              stacked
            >
              {statementRows.map((row) => (
                <TableRow key={row.affiliatePartnerId} data-testid="affiliate-statement-row">
                  <TableCell data-label={t('columns.partner')} className="text-sm">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <CodeText>{row.code}</CodeText>
                        <Badge variant={row.settled ? 'success' : 'warning'}>
                          {row.settled ? t('statement.settledBadge') : t('statement.unsettledBadge')}
                        </Badge>
                        {row.hasAnomalyFlag && (
                          <Badge variant="destructive" data-testid="affiliate-anomaly-badge">
                            {t('statement.anomalyBadge')}
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs font-medium text-foreground">{row.partnerName}</p>
                      {row.payoutRef && (
                        <p className="text-xs text-muted-foreground">
                          {t('statement.payoutRefLabel', { ref: row.payoutRef })}
                        </p>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('statement.ordersCol')} className="text-sm tabular-nums">
                    {row.orderCount}
                    {row.clawbackCount > 0 ? ` (${row.clawbackCount} ${t('statement.clawbacksShort')})` : ''}
                  </TableCell>
                  <TableCell data-label={t('statement.accruedCol')} className="text-sm tabular-nums">
                    <MoneyText>{formatMoney(row.accruedVnd, locale, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell data-label={t('statement.clawbackCol')} className="text-sm tabular-nums">
                    <MoneyText className={isNegativeAmount(row.clawbackVnd) ? 'text-destructive' : undefined}>
                      {formatMoney(row.clawbackVnd, locale, 'VND')}
                    </MoneyText>
                  </TableCell>
                  <TableCell data-label={t('statement.netPayableCol')} className="text-sm tabular-nums">
                    <MoneyText className="font-semibold text-foreground">
                      {formatMoney(row.netPayableVnd, locale, 'VND')}
                    </MoneyText>
                  </TableCell>
                  <TableCell data-label={t('columns.actions')} className="text-sm">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {canManage && !row.settled && isPositiveAmount(row.netPayableVnd) && (
                        <Button
                          type="button"
                          size="sm"
                          className={PHONE_TARGET}
                          onClick={() => {
                            setSettleRow(row);
                            setSettlePayoutRef('');
                            setSettleFinanceNote(row.financeHandoffNote ?? '');
                            setSettleNote('');
                            setSettleError(null);
                          }}
                          data-testid="affiliate-settle-btn"
                        >
                          {t('actions.markSettled')}
                        </Button>
                      )}
                      {canManage && row.partnerEmail && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => openNoticeDialog(row)}
                          data-testid="affiliate-send-notice-btn"
                        >
                          {t('actions.sendNotice')}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}

          {statementEntries.length > 0 && (
            <section className="space-y-2" aria-labelledby="affiliate-month-entries-heading">
              <h2 id="affiliate-month-entries-heading" className="text-sm font-semibold text-foreground">
                {t('statement.ledgerEntriesTitle', { month: statementMonth })}
              </h2>
              <DataTable
                head={[
                  t('ledger.kindCol'),
                  t('columns.partner'),
                  t('ledger.orderCol'),
                  t('ledger.amountCol'),
                  t('ledger.timeCol'),
                ]}
                stacked
              >
                {statementEntries.map((entry) => (
                  <TableRow key={entry.id} data-testid="affiliate-month-ledger-row">
                    <TableCell data-label={t('ledger.kindCol')} className="text-sm">
                      <Badge
                        variant={
                          entry.entryKind === 'accrual' || entry.entryKind === 'clawback_reversal'
                            ? 'success'
                            : entry.entryKind === 'clawback' || entry.entryKind === 'carry_forward_in'
                              ? 'destructive'
                              : 'secondary'
                        }
                      >
                        {t(`entryKind.${entry.entryKind}`)}
                      </Badge>
                    </TableCell>
                    <TableCell data-label={t('columns.partner')} className="text-sm">
                      <CodeText>{entry.partnerCode}</CodeText>
                      <span className="ml-1.5 text-xs text-muted-foreground">{entry.partnerName}</span>
                    </TableCell>
                    <TableCell data-label={t('ledger.orderCol')} className="text-sm">
                      {entry.salesOrderNumber ?? entry.payoutRef ?? '-'}
                      {entry.note && <p className="text-xs text-muted-foreground">{entry.note}</p>}
                    </TableCell>
                    <TableCell data-label={t('ledger.amountCol')} className="text-sm tabular-nums">
                      <MoneyText className={isNegativeAmount(entry.amount) ? 'text-destructive font-semibold' : 'font-semibold'}>
                        {formatMoney(entry.amount, locale, 'VND')}
                      </MoneyText>
                    </TableCell>
                    <TableCell data-label={t('ledger.timeCol')} className="text-xs text-muted-foreground tabular-nums">
                      {formatDateTime(entry.createdAt, locale)}
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </section>
          )}
        </div>
      )}

      {/* Register CTV Dialog */}
      <Dialog open={registerOpen} onOpenChange={setRegisterOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" closeLabel={tCommon('close')} data-testid="affiliate-register-dialog">
          <DialogHeader>
            <DialogTitle>{t('registerDialog.title')}</DialogTitle>
            <DialogDescription>{t('registerDialog.description')}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              setRegError(null);
              registerMutation.mutate();
            }}
          >
            <PartyPicker
              value={regParty}
              onPick={setRegParty}
              invalid={!regParty && Boolean(regError)}
              locked={false}
              allowClear={true}
              label={t('registerDialog.partyLabel')}
              testIdPrefix="affiliate-register-party"
            />
            <Field label={t('registerDialog.codeLabel')}>
              {(c) => (
                <Input
                  {...c}
                  required
                  maxLength={32}
                  placeholder={t('registerDialog.codePlaceholder')}
                  value={regCode}
                  onChange={(e) => setRegCode(e.target.value.toUpperCase())}
                  data-testid="affiliate-register-code"
                />
              )}
            </Field>
            <div className="space-y-1.5" role="group" aria-labelledby="affiliate-register-rate-kind-label">
              <span id="affiliate-register-rate-kind-label" className="text-sm font-medium leading-none">
                {t('registerDialog.rateKindLabel')}
              </span>
              <div className="grid grid-cols-2 gap-2">
                {(['percent', 'fixed_vnd'] as const).map((rk) => (
                  <Button
                    key={rk}
                    type="button"
                    size="sm"
                    variant={regRateKind === rk ? 'default' : 'outline'}
                    aria-pressed={regRateKind === rk}
                    className={PHONE_TARGET}
                    onClick={() => setRegRateKind(rk)}
                    data-testid={`affiliate-register-rate-kind-${rk}`}
                  >
                    {t(`rateKind.${rk}`)}
                  </Button>
                ))}
              </div>
            </div>
            <Field label={regRateKind === 'percent' ? t('registerDialog.ratePercentLabel') : t('registerDialog.rateFixedLabel')}>
              {(c) => (
                <Input
                  {...c}
                  required
                  inputMode="decimal"
                  value={regRateValue}
                  onChange={(e) => setRegRateValue(e.target.value)}
                  data-testid="affiliate-register-rate-value"
                />
              )}
            </Field>
            <Field label={t('registerDialog.landingSlugLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={60}
                  placeholder={t('registerDialog.landingSlugPlaceholder')}
                  value={regLandingSlug}
                  onChange={(e) => setRegLandingSlug(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('registerDialog.qrCodeLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={16}
                  placeholder={t('registerDialog.qrCodePlaceholder')}
                  value={regQrCode}
                  onChange={(e) => setRegQrCode(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('registerDialog.financeHandoffLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={AFFILIATE_NOTE_MAX}
                  placeholder={t('registerDialog.financeHandoffPlaceholder')}
                  value={regFinanceNote}
                  onChange={(e) => setRegFinanceNote(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('registerDialog.noteLabel')}>
              {(c) => (
                <Textarea
                  {...c}
                  rows={2}
                  maxLength={AFFILIATE_NOTE_MAX}
                  value={regNote}
                  onChange={(e) => setRegNote(e.target.value)}
                />
              )}
            </Field>
            {regError && <ErrorText>{regError}</ErrorText>}
            <DialogFooter>
              <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setRegisterOpen(false)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" size="sm" className={PHONE_TARGET} loading={registerMutation.isPending} data-testid="affiliate-register-submit">
                {t('registerDialog.submit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Edit Partner Dialog */}
      <Dialog open={editPartner !== null} onOpenChange={(open) => { if (!open) setEditPartner(null); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" closeLabel={tCommon('close')} data-testid="affiliate-edit-dialog">
          <DialogHeader>
            <DialogTitle>{t('editDialog.title', { code: editPartner?.code ?? '' })}</DialogTitle>
            <DialogDescription>{t('editDialog.description')}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              setEditError(null);
              updateMutation.mutate();
            }}
          >
            <div className="space-y-1.5" role="group" aria-labelledby="affiliate-edit-rate-kind-label">
              <span id="affiliate-edit-rate-kind-label" className="text-sm font-medium leading-none">
                {t('registerDialog.rateKindLabel')}
              </span>
              <div className="grid grid-cols-2 gap-2">
                {(['percent', 'fixed_vnd'] as const).map((rk) => (
                  <Button
                    key={rk}
                    type="button"
                    size="sm"
                    variant={editRateKind === rk ? 'default' : 'outline'}
                    aria-pressed={editRateKind === rk}
                    className={PHONE_TARGET}
                    onClick={() => setEditRateKind(rk)}
                  >
                    {t(`rateKind.${rk}`)}
                  </Button>
                ))}
              </div>
            </div>
            <Field label={editRateKind === 'percent' ? t('registerDialog.ratePercentLabel') : t('registerDialog.rateFixedLabel')}>
              {(c) => (
                <Input
                  {...c}
                  required
                  inputMode="decimal"
                  value={editRateValue}
                  onChange={(e) => setEditRateValue(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('registerDialog.landingSlugLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={60}
                  value={editLandingSlug}
                  onChange={(e) => setEditLandingSlug(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('registerDialog.qrCodeLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={16}
                  value={editQrCode}
                  onChange={(e) => setEditQrCode(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('registerDialog.financeHandoffLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={AFFILIATE_NOTE_MAX}
                  value={editFinanceNote}
                  onChange={(e) => setEditFinanceNote(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('registerDialog.noteLabel')}>
              {(c) => (
                <Textarea
                  {...c}
                  rows={2}
                  maxLength={AFFILIATE_NOTE_MAX}
                  value={editNote}
                  onChange={(e) => setEditNote(e.target.value)}
                />
              )}
            </Field>
            {editError && <ErrorText>{editError}</ErrorText>}
            <DialogFooter>
              <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setEditPartner(null)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" size="sm" className={PHONE_TARGET} loading={updateMutation.isPending} data-testid="affiliate-edit-submit">
                {t('editDialog.submit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Partner Ledger Dialog */}
      <Dialog open={ledgerPartner !== null} onOpenChange={(open) => { if (!open) setLedgerPartner(null); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg" closeLabel={tCommon('close')} data-testid="affiliate-ledger-dialog">
          <DialogHeader>
            <DialogTitle>{t('ledgerDialog.title', { code: ledgerPartner?.code ?? '' })}</DialogTitle>
            <DialogDescription>{t('ledgerDialog.description')}</DialogDescription>
          </DialogHeader>
          {partnerDetailQuery.isLoading ? (
            <TableSkeleton columns={3} rows={3} />
          ) : partnerDetailQuery.error ? (
            <ErrorText>{errorMessage(partnerDetailQuery.error)}</ErrorText>
          ) : (partnerDetailQuery.data?.entries ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('ledgerDialog.empty')}</p>
          ) : (
            <ul className="space-y-2">
              {(partnerDetailQuery.data?.entries ?? []).map((entry) => (
                <li key={entry.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border p-3 text-xs">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant={
                          entry.entryKind === 'accrual' || entry.entryKind === 'clawback_reversal'
                            ? 'success'
                            : entry.entryKind === 'clawback' || entry.entryKind === 'carry_forward_in'
                              ? 'destructive'
                              : 'secondary'
                        }
                      >
                        {t(`entryKind.${entry.entryKind}`)}
                      </Badge>
                      <span className="font-mono text-muted-foreground">{entry.statementMonth}</span>
                    </div>
                    {entry.salesOrderNumber && (
                      <p className="font-medium text-foreground">{entry.salesOrderNumber}</p>
                    )}
                    {entry.payoutRef && (
                      <p className="text-muted-foreground">
                        {t('statement.payoutRefLabel', { ref: entry.payoutRef })}
                      </p>
                    )}
                    {entry.note && <p className="text-muted-foreground">{entry.note}</p>}
                    <p className="text-muted-foreground tabular-nums">{formatDateTime(entry.createdAt, locale)}</p>
                  </div>
                  <div className="text-right tabular-nums">
                    <p className={isNegativeAmount(entry.amount) ? 'font-semibold text-destructive' : 'font-semibold text-foreground'}>
                      {formatMoney(entry.amount, locale, 'VND')}
                    </p>
                    {entry.orderNetBase && (
                      <p className="text-muted-foreground">
                        {t('ledgerDialog.netBaseShort', { amount: formatMoney(entry.orderNetBase, locale, 'VND') })}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setLedgerPartner(null)}>
              {tCommon('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manual Attribute Order Dialog */}
      <Dialog open={attrOpen} onOpenChange={setAttrOpen}>
        <DialogContent className="sm:max-w-md" closeLabel={tCommon('close')} data-testid="affiliate-attribute-dialog">
          <DialogHeader>
            <DialogTitle>{t('attributeDialog.title')}</DialogTitle>
            <DialogDescription>{t('attributeDialog.description')}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              setAttrError(null);
              attributeOrderMutation.mutate();
            }}
          >
            <Field label={t('attributeDialog.partnerLabel')}>
              {(c) => (
                <NativeSelect
                  {...c}
                  className={PHONE_TARGET}
                  value={attrPartnerId}
                  onChange={(e) => setAttrPartnerId(e.target.value)}
                >
                  {partners
                    .filter((p) => p.status === 'active')
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.code} - {p.partyName}
                      </option>
                    ))}
                </NativeSelect>
              )}
            </Field>
            <Field label={t('attributeDialog.orderIdLabel')}>
              {(c) => (
                <Input
                  {...c}
                  required
                  placeholder="00000000-0000-0000-0000-000000000000"
                  value={attrOrderId}
                  onChange={(e) => setAttrOrderId(e.target.value)}
                />
              )}
            </Field>
            {attrError && <ErrorText>{attrError}</ErrorText>}
            <DialogFooter>
              <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setAttrOpen(false)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" size="sm" className={PHONE_TARGET} loading={attributeOrderMutation.isPending}>
                {t('attributeDialog.submit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Mark Monthly Settlement Paid Dialog */}
      <Dialog open={settleRow !== null} onOpenChange={(open) => { if (!open) setSettleRow(null); }}>
        <DialogContent className="sm:max-w-md" closeLabel={tCommon('close')} data-testid="affiliate-settle-dialog">
          <DialogHeader>
            <DialogTitle>{t('settleDialog.title')}</DialogTitle>
            <DialogDescription>
              {settleRow
                ? t('settleDialog.description', {
                    code: settleRow.code,
                    month: settleRow.statementMonth,
                    amount: formatMoney(settleRow.netPayableVnd, locale, 'VND'),
                  })
                : ''}
            </DialogDescription>
          </DialogHeader>
          <p className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            {t('settleDialog.crmTrackingWarning')}
          </p>
          <form
            className="space-y-4"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              setSettleError(null);
              settleMutation.mutate();
            }}
          >
            <Field label={t('settleDialog.payoutRefLabel')}>
              {(c) => (
                <Input
                  {...c}
                  required
                  maxLength={AFFILIATE_PAYOUT_REF_MAX}
                  placeholder={t('settleDialog.payoutRefPlaceholder')}
                  value={settlePayoutRef}
                  onChange={(e) => setSettlePayoutRef(e.target.value)}
                  data-testid="affiliate-settle-payout-ref"
                />
              )}
            </Field>
            <Field label={t('settleDialog.financeHandoffLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={AFFILIATE_NOTE_MAX}
                  value={settleFinanceNote}
                  onChange={(e) => setSettleFinanceNote(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('settleDialog.noteLabel')}>
              {(c) => (
                <Textarea
                  {...c}
                  rows={2}
                  maxLength={AFFILIATE_NOTE_MAX}
                  value={settleNote}
                  onChange={(e) => setSettleNote(e.target.value)}
                />
              )}
            </Field>
            {settleError && <ErrorText>{settleError}</ErrorText>}
            <DialogFooter>
              <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setSettleRow(null)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" size="sm" className={PHONE_TARGET} loading={settleMutation.isPending} data-testid="affiliate-settle-submit">
                {t('settleDialog.submit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Dy Monthly Settlement Summary Email Dialog */}
      <Dialog open={noticeRow !== null} onOpenChange={(open) => { if (!open) closeNoticeDialog(); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" closeLabel={tCommon('close')} data-testid="affiliate-notice-dialog">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <span>{t('noticeDialog.title')}</span>
              {noticeDraft?.tainted && <AiWrittenBadge actorOrigin="mcp" tainted={true} />}
            </DialogTitle>
            <DialogDescription>
              {noticeRow
                ? t('noticeDialog.description', {
                    code: noticeRow.code,
                    month: noticeRow.statementMonth,
                    email: noticeRow.partnerEmail ?? '',
                  })
                : ''}
            </DialogDescription>
          </DialogHeader>
          {draftNoticeMutation.isPending || (noticeRow !== null && !noticeError && !noticeDraft) ? (
            <TableSkeleton columns={1} rows={3} />
          ) : (
            <form
              className="space-y-3"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                if (!noticeRow || !noticeDraft) return;
                setNoticeError(null);
                sendNoticeMutation.mutate();
              }}
            >
              {noticeDraft && noticeDraft.ai !== 'used' && (
                <p className="text-xs text-muted-foreground">{t('noticeDialog.deterministicHint')}</p>
              )}
              {noticeDraft?.hasAnomalyFlag && (
                <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-foreground">
                  {t('noticeDialog.anomalyWarning')}
                </p>
              )}
              <Field label={t('noticeDialog.subjectLabel')}>
                {(c) => (
                  <Input
                    {...c}
                    required
                    maxLength={160}
                    value={noticeSubject}
                    onChange={(e) => setNoticeSubject(e.target.value)}
                  />
                )}
              </Field>
              <Field label={t('noticeDialog.bodyLabel')}>
                {(c) => (
                  <Textarea
                    {...c}
                    required
                    rows={7}
                    maxLength={2000}
                    value={noticeBody}
                    onChange={(e) => setNoticeBody(e.target.value)}
                  />
                )}
              </Field>
              {noticeError && <ErrorText>{noticeError}</ErrorText>}
              <DialogFooter>
                <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={closeNoticeDialog}>
                  {tCommon('cancel')}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  className={PHONE_TARGET}
                  loading={sendNoticeMutation.isPending}
                  disabled={
                    sendNoticeMutation.isPending ||
                    !noticeRow ||
                    !noticeDraft ||
                    noticeSubject.trim() === '' ||
                    noticeBody.trim() === ''
                  }
                  data-testid="affiliate-notice-send"
                >
                  {t('noticeDialog.submit')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Uy CTV Promo-Kit Draft Dialog */}
      <Dialog open={promoOpen} onOpenChange={setPromoOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" closeLabel={tCommon('close')} data-testid="affiliate-promo-dialog">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <span>{t('promoDialog.title')}</span>
              {promoDraft?.tainted && <AiWrittenBadge actorOrigin="mcp" tainted={true} />}
            </DialogTitle>
            <DialogDescription>{t('promoDialog.description')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <Field label={t('promoDialog.offerFocusLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={120}
                  placeholder={t('promoDialog.offerFocusPlaceholder')}
                  value={promoOfferFocus}
                  onChange={(e) => setPromoOfferFocus(e.target.value)}
                />
              )}
            </Field>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={draftPromoMutation.isPending}
              onClick={() => draftPromoMutation.mutate()}
              data-testid="affiliate-promo-generate"
            >
              {t('promoDialog.generate')}
            </Button>
            {promoError && <ErrorText>{promoError}</ErrorText>}
            {promoDraft && (
              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5 text-sm" data-testid="affiliate-promo-result">
                {promoDraft.ai !== 'used' && (
                  <p className="text-xs text-muted-foreground">{t('promoDialog.deterministicHint')}</p>
                )}
                {promoDraft.topPartners.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-muted-foreground">{t('promoDialog.topPartnersLabel')}</p>
                    <ul className="space-y-1 text-xs">
                      {promoDraft.topPartners.map((tp) => (
                        <li key={tp.affiliatePartnerId} className="flex items-center justify-between gap-2">
                          <span>
                            <CodeText>{tp.code}</CodeText> · {tp.partnerName}
                          </span>
                          <span className="tabular-nums font-medium">
                            {tp.orderCount} · {formatMoney(tp.netPayableVnd, locale, 'VND')}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">{t('promoDialog.headlineLabel')}</p>
                  <p className="font-semibold text-foreground">{promoDraft.headline}</p>
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">{t('promoDialog.captionLabel')}</p>
                  <p className="whitespace-pre-wrap text-foreground">
                    {promoDraft.sharePath && promoDraft.sharePath.startsWith('/')
                      ? promoDraft.caption.replaceAll(
                          promoDraft.sharePath,
                          `${serverOrigin()}${promoDraft.sharePath}`,
                        )
                      : promoDraft.caption}
                  </p>
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">{t('promoDialog.ctaLabel')}</p>
                  <p className="font-medium text-foreground">{promoDraft.ctaText}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={async () => {
                    const resolvedCaption =
                      promoDraft.sharePath && promoDraft.sharePath.startsWith('/')
                        ? promoDraft.caption.replaceAll(
                            promoDraft.sharePath,
                            `${serverOrigin()}${promoDraft.sharePath}`,
                          )
                        : promoDraft.caption;
                    const combined = `${promoDraft.headline}\n\n${resolvedCaption}\n\n${promoDraft.ctaText}`;
                    const ok = await copyTextToClipboard(combined);
                    toast(ok ? t('toast.promoCopied') : t('toast.copyFailed'), ok ? 'success' : 'error');
                  }}
                >
                  {t('promoDialog.copyAll')}
                </Button>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setPromoOpen(false)}>
              {tCommon('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
