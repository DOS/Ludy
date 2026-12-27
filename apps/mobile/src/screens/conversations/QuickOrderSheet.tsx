// SPDX-License-Identifier: AGPL-3.0-only
// Modal sheet for creating a direct Sales Order with VietQR payment card inside Mobile Inbox (issue #13112, Wave J5).

import type { LudyClient } from '@ludy/client';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  SafeAreaView,
  ScrollView,
  Share,
  Text,
  TextInput,
  View,
} from 'react-native';
import { deviceCrypto } from '../../platform/crypto.ts';
import { createSharePort } from '../../platform/share.ts';
import { t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { createIdempotencyKey, formatMoney, type Locale } from '../approvals/format.ts';
import { createQuickOrderWithVietQr, loadQuickOrderCatalog } from './actions.ts';
import type { OrgRole } from './model.ts';
import {
  adjustQuickOrderQuantity,
  buildPublicOrderUrl,
  computeQuickOrderLineAmounts,
  computeQuickOrderTotals,
  formatQuickOrderVietQrSummary,
  QUICK_ORDER_VAT_RATES,
  type QuickOrderCatalogEntry,
  type QuickOrderCreatedSummary,
  type QuickOrderDraftLine,
} from './quick-order-model.ts';

interface QuickOrderSheetProps {
  visible: boolean;
  client: LudyClient;
  serverUrl: string;
  conversationId: string;
  partyId: string | null;
  initialBuyerName: string;
  role: OrgRole;
  locale: Locale;
  isOffline: boolean;
  canInsertReply: boolean;
  onKernelError: (error: unknown) => void;
  onClose: () => void;
  onInsertSummary: (summaryText: string, orderNumber: string) => void;
}

export function QuickOrderSheet(props: QuickOrderSheetProps) {
  const {
    visible,
    client,
    serverUrl,
    conversationId,
    partyId,
    initialBuyerName,
    role,
    locale,
    isOffline,
    canInsertReply,
    onKernelError,
    onClose,
    onInsertSummary,
  } = props;
  const palette = usePalette();
  const sharePort = useMemo(
    () =>
      createSharePort({
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [],
  );

  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalogEntries, setCatalogEntries] = useState<QuickOrderCatalogEntry[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogReloadTick, setCatalogReloadTick] = useState(0);
  const [currency, setCurrency] = useState('VND');
  const [orgConfigReady, setOrgConfigReady] = useState(false);

  const [customDesc, setCustomDesc] = useState('');
  const [customPrice, setCustomPrice] = useState('');
  const [customUnit, setCustomUnit] = useState('');
  const [defaultVat, setDefaultVat] = useState<string>('10%');
  const [customVat, setCustomVat] = useState<string>('10%');
  const [pendingStockItemId, setPendingStockItemId] = useState<string | null>(null);

  const [lines, setLines] = useState<QuickOrderDraftLine[]>([]);
  const [buyerName, setBuyerName] = useState(initialBuyerName);
  const [buyerPhone, setBuyerPhone] = useState('');
  const [buyerAddress, setBuyerAddress] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [shareFeedback, setShareFeedback] = useState<{ tone: 'info' | 'warn'; text: string } | null>(null);
  const [created, setCreated] = useState<QuickOrderCreatedSummary | null>(null);

  const lineCounterRef = useRef(0);
  const pendingIdempotencyKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const sessionTokenRef = useRef(0);
  const customVatTouchedRef = useRef(false);
  const initialBuyerNameRef = useRef(initialBuyerName);
  initialBuyerNameRef.current = initialBuyerName;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionTokenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    sessionTokenRef.current += 1;
    if (!visible) return;
    setCatalogSearch('');
    setOrgConfigReady(false);
    setCustomDesc('');
    setCustomPrice('');
    setCustomUnit('');
    setDefaultVat('10%');
    setCustomVat('10%');
    customVatTouchedRef.current = false;
    setPendingStockItemId(null);
    setLines([]);
    setBuyerName(initialBuyerNameRef.current);
    setBuyerPhone('');
    setBuyerAddress('');
    setSubmitting(false);
    setErrorText(null);
    setShareFeedback(null);
    setCreated(null);
    pendingIdempotencyKeyRef.current = null;
  }, [visible, conversationId]);

  useEffect(() => {
    if (!visible || isOffline || created) return;
    let cancelled = false;
    setCatalogLoading(true);
    const timer = setTimeout(() => {
      void loadQuickOrderCatalog(
        { client, isOffline, onKernelError },
        { search: catalogSearch, partyId },
      )
        .then((res) => {
          if (cancelled) return;
          if (res.ok) {
            setCatalogEntries(res.value.entries);
            setCurrency(res.value.orgBaseCurrency || 'VND');
            setOrgConfigReady(res.value.currencyResolved);
            setDefaultVat(res.value.defaultVat || '10%');
            if (!customVatTouchedRef.current) {
              setCustomVat(res.value.defaultVat || '10%');
            }
            if (!res.value.currencyResolved) {
              setErrorText(t('conversations.quickOrder.error.currencyUnavailable'));
            } else {
              setErrorText((prev) =>
                prev === t('conversations.quickOrder.error.currencyUnavailable') ? null : prev,
              );
            }
          } else if (res.reason !== 'auth') {
            setCatalogEntries([]);
            setErrorText(
              res.reason === 'offline'
                ? t('conversations.quickOrder.error.offline')
                : res.message || res.code || t('home.error.generic'),
            );
          }
        })
        .finally(() => {
          if (!cancelled) setCatalogLoading(false);
        });
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [visible, isOffline, created, catalogSearch, catalogReloadTick, client, partyId, onKernelError]);

  const totals = useMemo(() => computeQuickOrderTotals(lines, currency), [lines, currency]);

  const formattedSummary = useMemo(() => {
    if (!created) return '';
    return formatQuickOrderVietQrSummary(created, { locale, t, serverUrl });
  }, [created, locale, serverUrl]);

  const publicOrderUrl = useMemo(
    () => (created ? buildPublicOrderUrl(serverUrl, created.orderLink) : null),
    [created, serverUrl],
  );

  function invalidateSubmitKey() {
    pendingIdempotencyKeyRef.current = null;
  }

  function handleAddCatalogEntry(entry: QuickOrderCatalogEntry) {
    if (submitting || !orgConfigReady) return;
    if (entry.unitPrice === null) {
      setCustomDesc(entry.description);
      setCustomUnit(entry.unit ?? '');
      setCustomPrice('');
      setPendingStockItemId(entry.stockItemId);
      setErrorText(
        t('conversations.quickOrder.catalogNeedsPriceHint', {
          name: entry.name,
          currency,
        }),
      );
      return;
    }
    const resolvedUnitPrice = entry.unitPrice;
    setErrorText(null);
    invalidateSubmitKey();
    setLines((prev) => {
      const existingIndex = prev.findIndex(
        (line) =>
          (entry.stockItemId && line.stockItemId === entry.stockItemId) ||
          (entry.quotePresetId && line.quotePresetId === entry.quotePresetId),
      );
      if (existingIndex !== -1) {
        return prev.map((line, idx) =>
          idx === existingIndex
            ? { ...line, quantity: adjustQuickOrderQuantity(line.quantity, 1) }
            : line,
        );
      }
      lineCounterRef.current += 1;
      return [
        ...prev,
        {
          localId: `line-${lineCounterRef.current}`,
          description: entry.description,
          unit: entry.unit,
          quantity: '1',
          unitPrice: resolvedUnitPrice,
          vatRate: entry.vatRate || defaultVat,
          stockItemId: entry.stockItemId,
          quotePresetId: entry.quotePresetId,
        },
      ];
    });
  }

  function handleAddCustomLine() {
    if (submitting || !orgConfigReady) return;
    const desc = customDesc.trim();
    const price = customPrice.trim().replace(/\s+/g, '');
    if (!desc || !/^\d{1,16}(?:\.\d{1,8})?$/.test(price)) {
      setErrorText(t('conversations.quickOrder.error.invalidLine'));
      return;
    }
    setErrorText(null);
    invalidateSubmitKey();
    lineCounterRef.current += 1;
    setLines((prev) => [
      ...prev,
      {
        localId: `line-${lineCounterRef.current}`,
        description: desc,
        unit: customUnit.trim() || null,
        quantity: '1',
        unitPrice: price,
        vatRate: customVat,
        stockItemId: pendingStockItemId,
        quotePresetId: null,
      },
    ]);
    setCustomDesc('');
    setCustomPrice('');
    setCustomUnit('');
    setPendingStockItemId(null);
  }

  function handleStepQuantity(localId: string, delta: 1 | -1) {
    if (submitting) return;
    setErrorText(null);
    invalidateSubmitKey();
    setLines((prev) =>
      prev.map((line) =>
        line.localId === localId
          ? { ...line, quantity: adjustQuickOrderQuantity(line.quantity, delta) }
          : line,
      ),
    );
  }

  function handleRemoveLine(localId: string) {
    if (submitting) return;
    setErrorText(null);
    invalidateSubmitKey();
    setLines((prev) => prev.filter((line) => line.localId !== localId));
  }

  async function handleSubmit() {
    if (submitting || !orgConfigReady) return;
    const token = sessionTokenRef.current;
    setErrorText(null);
    setSubmitting(true);
    try {
      if (!pendingIdempotencyKeyRef.current) {
        pendingIdempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
      }
      const outcome = await createQuickOrderWithVietQr(
        { client, crypto: deviceCrypto, isOffline, onKernelError },
        {
          conversationId,
          partyId,
          buyerName,
          buyerPhone,
          buyerAddress,
          currency,
          lines,
          role,
          idempotencyKey: pendingIdempotencyKeyRef.current,
        },
      );
      if (!mountedRef.current || sessionTokenRef.current !== token) return;
      if (!outcome.ok) {
        if (outcome.reason === 'auth') return;
        if (outcome.reason === 'viewer') {
          setErrorText(t('conversations.quickOrder.error.viewer'));
          return;
        }
        if (outcome.reason === 'offline') {
          setErrorText(t('conversations.quickOrder.error.offline'));
          return;
        }
        if (outcome.reason === 'no-lines') {
          setErrorText(t('conversations.quickOrder.error.noLines'));
          return;
        }
        if (outcome.reason === 'invalid-line') {
          setErrorText(t('conversations.quickOrder.error.invalidLine'));
          return;
        }
        if (outcome.reason === 'invalid-char') {
          setErrorText(t('conversations.quickOrder.error.invalidChar'));
          return;
        }
        if (outcome.reason === 'kernel-step-up') {
          setErrorText(t('stepUp.kernel'));
          return;
        }
        setErrorText(
          t('conversations.quickOrder.error.failed', {
            detail: outcome.message || outcome.code || t('home.error.generic'),
          }),
        );
        return;
      }
      pendingIdempotencyKeyRef.current = null;
      setCreated(outcome.value);
    } finally {
      if (mountedRef.current && sessionTokenRef.current === token) {
        setSubmitting(false);
      }
    }
  }

  async function handleShareSummary() {
    if (!created || !formattedSummary) return;
    const token = sessionTokenRef.current;
    const status = await sharePort.shareText({
      title: t('conversations.quickOrder.summaryHeader', { number: created.order.number }),
      message: formattedSummary,
    });
    if (!mountedRef.current || sessionTokenRef.current !== token) return;
    if (status === 'shared') {
      setShareFeedback({ tone: 'info', text: t('conversations.quickOrder.sharedSuccess') });
    } else if (status === 'unavailable') {
      setShareFeedback({ tone: 'warn', text: t('conversations.quickOrder.shareUnavailable') });
    }
  }

  return (
    <Modal
      visible={visible}
      animationType="slide"
      onRequestClose={() => {
        if (!submitting) onClose();
      }}
    >
      <SafeAreaView style={[styles.scrollContainer, { backgroundColor: palette.background }]}>
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Title>{t('conversations.quickOrder.title')}</Title>
            </View>
            <LinkButton
              label={t('conversations.quickOrder.close')}
              disabled={submitting}
              onPress={onClose}
            />
          </View>

          <Body tone="muted">{t('conversations.quickOrder.subtitle')}</Body>

          {errorText ? (
            <Banner tone="danger">
              <Body tone="danger">{errorText}</Body>
              {!created && !orgConfigReady && !catalogLoading && !isOffline ? (
                <SecondaryButton
                  label={t('home.retry')}
                  onPress={() => {
                    setErrorText(null);
                    setCatalogReloadTick((n) => n + 1);
                  }}
                />
              ) : null}
            </Banner>
          ) : null}

          {created ? (
            <View style={{ gap: 12 }}>
              <Banner tone="info">
                <Body>
                  {t('conversations.quickOrder.createdBanner', { number: created.order.number })}
                </Body>
              </Banner>

              <View
                style={[
                  styles.card,
                  { borderColor: palette.primary, borderWidth: 1.5, backgroundColor: palette.surface },
                ]}
              >
                <SectionHeading>{t('conversations.quickOrder.vietQrTitle')}</SectionHeading>

                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('conversations.quickOrder.orderNumber')}
                  </Text>
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {created.order.number}
                  </Text>
                </View>

                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('conversations.quickOrder.amountDue')}
                  </Text>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {formatMoney(
                      created.paymentInfo?.amountDue ??
                        created.paymentInfo?.total ??
                        created.order.total,
                      created.paymentInfo?.currency ?? created.order.currency,
                      locale,
                    )}
                  </Text>
                </View>

                {created.paymentInfo?.vietQr?.bankCode ? (
                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('conversations.quickOrder.bank')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text }]}>
                      {created.paymentInfo.vietQr.bankCode}
                    </Text>
                  </View>
                ) : null}

                {created.paymentInfo?.vietQr?.accountNumber ? (
                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('conversations.quickOrder.accountNumber')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text }]}>
                      {created.paymentInfo.vietQr.accountNumber}
                    </Text>
                  </View>
                ) : null}

                {created.paymentInfo?.vietQr?.transferCode ||
                created.paymentInfo?.paymentCode ||
                created.order.paymentCode ? (
                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('conversations.quickOrder.transferCode')}
                    </Text>
                    <Badge
                      label={
                        created.paymentInfo?.vietQr?.transferCode ??
                        created.paymentInfo?.paymentCode ??
                        created.order.paymentCode ??
                        ''
                      }
                      tone="info"
                    />
                  </View>
                ) : null}

                {!created.paymentInfo?.vietQr?.accountNumber && created.paymentInfo?.bankNote ? (
                  <View style={{ gap: 2 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('conversations.quickOrder.bankNote')}
                    </Text>
                    <Body>{created.paymentInfo.bankNote}</Body>
                  </View>
                ) : null}

                {!created.paymentInfo?.vietQr?.accountNumber && !created.paymentInfo?.bankNote ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('conversations.quickOrder.noVietQrHint')}
                  </Text>
                ) : null}

                {publicOrderUrl ? (
                  <View style={{ gap: 2 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('conversations.quickOrder.publicLink')}
                    </Text>
                    <Text style={[styles.meta, { color: palette.primary }]} selectable>
                      {publicOrderUrl}
                    </Text>
                  </View>
                ) : null}
              </View>

              {shareFeedback ? (
                <Banner tone={shareFeedback.tone}>
                  <Body tone={shareFeedback.tone === 'warn' ? 'warning' : 'normal'}>
                    {shareFeedback.text}
                  </Body>
                </Banner>
              ) : null}

              {canInsertReply ? (
                <PrimaryButton
                  label={t('conversations.quickOrder.insertReply')}
                  onPress={() => onInsertSummary(formattedSummary, created.order.number)}
                />
              ) : null}

              <SecondaryButton
                label={t('conversations.quickOrder.shareSummary')}
                onPress={() => void handleShareSummary()}
              />
            </View>
          ) : (
            <View style={{ gap: 14 }}>
              {/* Catalog & Presets */}
              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <SectionHeading>{t('conversations.quickOrder.catalogTitle')}</SectionHeading>
                <TextInput
                  accessibilityLabel={t('conversations.quickOrder.catalogSearchPlaceholder')}
                  value={catalogSearch}
                  onChangeText={setCatalogSearch}
                  editable={!submitting}
                  placeholder={t('conversations.quickOrder.catalogSearchPlaceholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                  ]}
                />
                {catalogLoading ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 }}>
                    <ActivityIndicator accessibilityLabel={t('conversations.quickOrder.catalogLoading')} />
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('conversations.quickOrder.catalogLoading')}
                    </Text>
                  </View>
                ) : catalogEntries.length === 0 ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('conversations.quickOrder.catalogEmpty')}
                  </Text>
                ) : (
                  <View style={{ gap: 8 }}>
                    {catalogEntries.slice(0, 12).map((entry) => (
                      <View
                        key={entry.id}
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          borderTopWidth: 1,
                          borderTopColor: palette.border,
                          paddingTop: 8,
                        }}
                      >
                        <View style={{ flex: 1, gap: 2 }}>
                          <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                            {entry.name}
                          </Text>
                          <View style={styles.actionsRow}>
                            <Text style={[styles.meta, { color: entry.unitPrice === null ? palette.muted : palette.text }]}>
                              {entry.unitPrice === null
                                ? t('conversations.quickOrder.catalogNoPrice', { currency })
                                : `${formatMoney(entry.unitPrice, entry.currency ?? currency, locale)}${entry.unit ? ` / ${entry.unit}` : ''}`}
                            </Text>
                            {entry.source === 'preset' ? (
                              <Badge label={t('conversations.quickOrder.catalogPresetBadge')} tone="info" />
                            ) : entry.onHand !== null ? (
                              <Badge
                                label={t('conversations.quickOrder.catalogStockBadge', { qty: entry.onHand })}
                                tone="info"
                              />
                            ) : null}
                          </View>
                        </View>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`${t('conversations.quickOrder.catalogAdd')} ${entry.name}`}
                          disabled={submitting || !orgConfigReady}
                          onPress={() => handleAddCatalogEntry(entry)}
                          style={{
                            minHeight: 48,
                            minWidth: 68,
                            paddingHorizontal: 14,
                            borderRadius: 10,
                            borderWidth: 1,
                            borderColor: palette.primary,
                            backgroundColor: palette.background,
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          <Text style={{ fontSize: 14, fontWeight: '700', color: palette.primary }}>
                            {t('conversations.quickOrder.catalogAdd')}
                          </Text>
                        </Pressable>
                      </View>
                    ))}
                  </View>
                )}
              </View>

              {/* Custom Line */}
              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <SectionHeading>{t('conversations.quickOrder.customTitle')}</SectionHeading>
                <TextInput
                  accessibilityLabel={t('conversations.quickOrder.customDescPlaceholder')}
                  value={customDesc}
                  editable={!submitting && orgConfigReady}
                  onChangeText={(next) => {
                    setCustomDesc(next);
                    if (next.trim() === '') setPendingStockItemId(null);
                  }}
                  placeholder={t('conversations.quickOrder.customDescPlaceholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                  ]}
                />
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <TextInput
                    accessibilityLabel={t('conversations.quickOrder.customPricePlaceholder')}
                    value={customPrice}
                    editable={!submitting && orgConfigReady}
                    onChangeText={setCustomPrice}
                    keyboardType="decimal-pad"
                    placeholder={t('conversations.quickOrder.customPricePlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[
                      styles.input,
                      {
                        flex: 1,
                        borderColor: palette.border,
                        color: palette.text,
                        backgroundColor: palette.background,
                      },
                    ]}
                  />
                  <TextInput
                    accessibilityLabel={t('conversations.quickOrder.customUnitPlaceholder')}
                    value={customUnit}
                    editable={!submitting && orgConfigReady}
                    onChangeText={setCustomUnit}
                    placeholder={t('conversations.quickOrder.customUnitPlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[
                      styles.input,
                      {
                        flex: 1,
                        borderColor: palette.border,
                        color: palette.text,
                        backgroundColor: palette.background,
                      },
                    ]}
                  />
                </View>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('conversations.quickOrder.customVatLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {QUICK_ORDER_VAT_RATES.map((rate) => (
                    <ChoiceChip
                      key={rate}
                      label={rate}
                      selected={customVat === rate}
                      disabled={submitting || !orgConfigReady}
                      onPress={() => {
                        customVatTouchedRef.current = true;
                        setCustomVat(rate);
                      }}
                    />
                  ))}
                </View>
                <SecondaryButton
                  label={t('conversations.quickOrder.customAddButton')}
                  disabled={submitting || !orgConfigReady}
                  onPress={handleAddCustomLine}
                />
              </View>

              {/* Selected Lines */}
              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <SectionHeading>
                  {t('conversations.quickOrder.linesTitle', { count: String(lines.length) })}
                </SectionHeading>
                {lines.length === 0 ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('conversations.quickOrder.linesEmpty')}
                  </Text>
                ) : (
                  lines.map((line) => {
                    const lineAmounts = computeQuickOrderLineAmounts(line, currency);
                    return (
                      <View
                        key={line.localId}
                        style={{
                          borderTopWidth: 1,
                          borderTopColor: palette.border,
                          paddingTop: 10,
                          gap: 8,
                        }}
                      >
                        <View style={styles.row}>
                          <View style={{ flex: 1 }}>
                            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                              {line.description}
                            </Text>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {`${formatMoney(line.unitPrice, currency, locale)}${line.unit ? ` / ${line.unit}` : ''} | ${line.vatRate}`}
                            </Text>
                          </View>
                          <Text style={[styles.amount, { color: palette.text }]}>
                            {formatMoney(lineAmounts.amount, currency, locale)}
                          </Text>
                        </View>
                        <View style={styles.row}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t('conversations.quickOrder.qtyDecreaseA11y', {
                                name: line.description,
                              })}
                              disabled={submitting}
                              onPress={() => handleStepQuantity(line.localId, -1)}
                              style={{
                                minHeight: 48,
                                minWidth: 48,
                                borderRadius: 10,
                                borderWidth: 1,
                                borderColor: palette.border,
                                backgroundColor: palette.background,
                                alignItems: 'center',
                                justifyContent: 'center',
                              }}
                            >
                              <Text style={{ fontSize: 18, fontWeight: '700', color: palette.text }}>-</Text>
                            </Pressable>
                            <Text style={[styles.body, { color: palette.text, minWidth: 32, textAlign: 'center' }]}>
                              {line.quantity}
                            </Text>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t('conversations.quickOrder.qtyIncreaseA11y', {
                                name: line.description,
                              })}
                              disabled={submitting}
                              onPress={() => handleStepQuantity(line.localId, 1)}
                              style={{
                                minHeight: 48,
                                minWidth: 48,
                                borderRadius: 10,
                                borderWidth: 1,
                                borderColor: palette.border,
                                backgroundColor: palette.background,
                                alignItems: 'center',
                                justifyContent: 'center',
                              }}
                            >
                              <Text style={{ fontSize: 18, fontWeight: '700', color: palette.text }}>+</Text>
                            </Pressable>
                          </View>
                          <LinkButton
                            label={t('conversations.quickOrder.removeLine')}
                            accessibilityLabel={`${t('conversations.quickOrder.removeLine')} ${line.description}`}
                            disabled={submitting}
                            onPress={() => handleRemoveLine(line.localId)}
                          />
                        </View>
                      </View>
                    );
                  })
                )}
              </View>

              {/* Optional Buyer Details */}
              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <SectionHeading>{t('conversations.quickOrder.buyerTitle')}</SectionHeading>
                <TextInput
                  accessibilityLabel={t('conversations.quickOrder.buyerNamePlaceholder')}
                  value={buyerName}
                  editable={!submitting}
                  onChangeText={(next) => {
                    if (submitting) return;
                    setBuyerName(next);
                    invalidateSubmitKey();
                  }}
                  placeholder={t('conversations.quickOrder.buyerNamePlaceholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                  ]}
                />
                <TextInput
                  accessibilityLabel={t('conversations.quickOrder.buyerPhonePlaceholder')}
                  value={buyerPhone}
                  editable={!submitting}
                  onChangeText={(next) => {
                    if (submitting) return;
                    setBuyerPhone(next);
                    invalidateSubmitKey();
                  }}
                  keyboardType="phone-pad"
                  placeholder={t('conversations.quickOrder.buyerPhonePlaceholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                  ]}
                />
                <TextInput
                  accessibilityLabel={t('conversations.quickOrder.buyerAddressPlaceholder')}
                  value={buyerAddress}
                  editable={!submitting}
                  onChangeText={(next) => {
                    if (submitting) return;
                    setBuyerAddress(next);
                    invalidateSubmitKey();
                  }}
                  placeholder={t('conversations.quickOrder.buyerAddressPlaceholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                  ]}
                />
              </View>

              {/* Totals Summary */}
              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('conversations.quickOrder.subtotal')}
                  </Text>
                  <Text style={[styles.body, { color: palette.text }]}>
                    {formatMoney(totals.subtotal, currency, locale)}
                  </Text>
                </View>
                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('conversations.quickOrder.vat')}
                  </Text>
                  <Text style={[styles.body, { color: palette.text }]}>
                    {formatMoney(totals.vatAmount, currency, locale)}
                  </Text>
                </View>
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('conversations.quickOrder.total')}
                  </Text>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {formatMoney(totals.total, currency, locale)}
                  </Text>
                </View>
              </View>

              <PrimaryButton
                label={
                  submitting
                    ? t('conversations.quickOrder.submitting')
                    : t('conversations.quickOrder.submit')
                }
                busy={submitting}
                disabled={!orgConfigReady || submitting || isOffline || role === 'viewer' || lines.length === 0}
                onPress={() => void handleSubmit()}
              />
            </View>
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}
