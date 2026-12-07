// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import {
  Check,
  Landmark,
  PenLine,
  QrCode,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  UserRound,
} from 'lucide-react';
import { type KeyboardEvent, useRef, useState } from 'react';
import type { EsignCopy } from '../../content/esign-vi';
import type { Dictionary } from '../../content/vi';
import { Chip } from '../landing/ui';

type Props = { dict: Dictionary; copy: EsignCopy };
type TabId = 'sign' | 'qr' | 'vy';

function MiniQrSvg({ className = 'size-16' }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} fill="none" aria-hidden="true">
      <rect x="2" y="2" width="18" height="18" rx="2.5" stroke="currentColor" strokeWidth="3.5" />
      <rect x="7.5" y="7.5" width="7" height="7" rx="1" fill="currentColor" />
      <rect x="44" y="2" width="18" height="18" rx="2.5" stroke="currentColor" strokeWidth="3.5" />
      <rect x="49.5" y="7.5" width="7" height="7" rx="1" fill="currentColor" />
      <rect x="2" y="44" width="18" height="18" rx="2.5" stroke="currentColor" strokeWidth="3.5" />
      <rect x="7.5" y="49.5" width="7" height="7" rx="1" fill="currentColor" />
      <rect x="26" y="4" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="34" y="4" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="26" y="13" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="34" y="13" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="4" y="26" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="13" y="26" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="26" y="26" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="3" />
      <rect x="30" y="30" width="4" height="4" rx="0.5" fill="currentColor" />
      <rect x="44" y="26" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="54" y="26" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="44" y="35" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="26" y="45" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="34" y="45" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="44" y="45" width="16" height="5" rx="1" fill="currentColor" />
      <rect x="26" y="55" width="14" height="5" rx="1" fill="currentColor" />
      <rect x="46" y="55" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="55" y="55" width="5" height="5" rx="1" fill="currentColor" />
    </svg>
  );
}

function RedStampSvg({ line1, line2, midText }: { line1: string; line2: string; midText: string }) {
  return (
    <svg viewBox="0 0 84 84" className="esign-stamp-drop size-14 shrink-0 text-bad sm:size-16" fill="none" aria-hidden="true">
      <circle cx="42" cy="42" r="38" stroke="currentColor" strokeWidth="2.5" />
      <circle cx="42" cy="42" r="32" stroke="currentColor" strokeWidth="1.2" strokeDasharray="3 2" />
      <path d="M18 41h48" stroke="currentColor" strokeWidth="1" opacity="0.55" />
      <text
        x="42"
        y="27"
        textAnchor="middle"
        fill="currentColor"
        fontSize="5.5"
        fontWeight="600"
        letterSpacing="0.5"
      >
        {line1}
      </text>
      <text
        x="42"
        y="35"
        textAnchor="middle"
        fill="currentColor"
        fontSize="5.5"
        fontWeight="600"
        letterSpacing="0.5"
      >
        {line2}
      </text>
      <text
        x="42"
        y="53"
        textAnchor="middle"
        fill="currentColor"
        fontSize="8.5"
        fontWeight="600"
        letterSpacing="0.9"
      >
        {midText}
      </text>
    </svg>
  );
}

export function EsignInteractiveHero({ dict, copy }: Props) {
  const f = copy.fragments.hero;
  const [activeTab, setActiveTab] = useState<TabId>('sign');
  const [signed, setSigned] = useState(false);
  const [vyApplied, setVyApplied] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = f.tabs.length;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % count;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = count - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = f.tabs[nextIndex];
    if (!target) return;
    setActiveTab(target.id);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <figure aria-label={f.label} className="rounded-xl border border-line bg-surface p-4 sm:p-6">
      {/* Top chrome: sample org + workflow tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-subtle">
          <span className="font-medium text-fg">{dict.shell.org}</span>
          <Chip tone="neutral">{copy.fragments.sample}</Chip>
        </div>
        <div
          role="tablist"
          aria-label={f.tablistLabel}
          className="inline-flex flex-wrap gap-1.5 rounded-lg bg-surface-2 p-1"
        >
          {f.tabs.map((tab, index) => {
            const isSelected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                type="button"
                role="tab"
                id={`esign-tab-${tab.id}`}
                tabIndex={isSelected ? 0 : -1}
                aria-selected={isSelected}
                aria-controls={`esign-panel-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, index)}
                className={`inline-flex min-h-11 items-center justify-center rounded-md px-3.5 text-xs font-medium transition-colors sm:text-sm ${
                  isSelected
                    ? 'border border-line-strong/50 bg-surface text-fg'
                    : 'border border-transparent text-muted hover:text-fg'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Fixed-height stage to guarantee CLS = 0 across tab switches & signing */}
      <div className="mt-5 flex min-h-[370px] flex-col justify-center sm:min-h-[390px]">
        {activeTab === 'sign' ? (
          <div
            id="esign-panel-sign"
            role="tabpanel"
            aria-labelledby="esign-tab-sign"
            className="grid items-center gap-6 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,0.85fr)]"
          >
            {/* Visual A4 contract canvas */}
            <div className="relative rounded-lg border border-line bg-bg p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
                <span className="text-xs font-semibold text-fg sm:text-sm">{f.docTitle}</span>
                <Chip tone={signed ? 'ok' : 'accent'}>
                  {signed ? <ShieldCheck className="size-3.5" aria-hidden="true" /> : <PenLine className="size-3.5" aria-hidden="true" />}
                  {signed ? f.sign.statusSealed : f.sign.statusPending}
                </Chip>
              </div>

              {/* Clean graphic skeleton lines representing contract hierarchy */}
              <div className="mt-4 space-y-2.5" aria-hidden="true">
                <div className="h-2.5 w-2/5 rounded-full bg-line-strong/60" />
                <div className="h-2 w-full rounded-full bg-line" />
                <div className="h-2 w-11/12 rounded-full bg-line" />
                <div className="h-2 w-4/5 rounded-full bg-line" />
                <div className="grid grid-cols-3 gap-2 pt-2">
                  <div className="h-7 rounded-sm border border-line bg-surface" />
                  <div className="h-7 rounded-sm border border-line bg-surface" />
                  <div className="h-7 rounded-sm border border-line bg-surface-2" />
                </div>
              </div>

              {/* Interactive signature & stamp zone */}
              <button
                type="button"
                onClick={() => setSigned((v) => !v)}
                aria-pressed={signed}
                aria-label={signed ? `${f.sign.statusSealed} - ${f.sign.signerName} (${f.sign.ctaReset})` : f.sign.sigZoneHint}
                className={`mt-5 flex min-h-[96px] w-full items-center justify-between gap-3 rounded-lg border-2 border-dashed px-3.5 py-3 text-left transition-colors sm:px-4 ${
                  signed
                    ? 'border-ok/60 bg-surface'
                    : 'border-accent/60 bg-accent-soft/40 hover:bg-accent-soft/70'
                }`}
              >
                <div className="flex min-w-0 flex-1 flex-col justify-center">
                  {signed ? (
                    <>
                      <svg
                        viewBox="0 0 210 52"
                        className="h-11 w-full max-w-44 min-w-0 text-accent-ink"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          className="esign-draw-sig"
                          d="M10 38 C24 10, 38 10, 42 34 C46 46, 58 20, 72 24 C84 28, 86 40, 102 32 C116 24, 126 14, 134 30 C140 42, 158 22, 174 28 C184 32, 192 26, 200 22"
                          stroke="currentColor"
                          strokeWidth="2.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                      <span className="mt-0.5 truncate text-xs font-medium text-muted">{f.sign.signerName}</span>
                    </>
                  ) : (
                    <span className="flex items-center gap-2 text-sm font-medium text-accent-ink">
                      <PenLine className="size-4 shrink-0" aria-hidden="true" />
                      {f.sign.sigZoneHint}
                    </span>
                  )}
                </div>
                {signed ? (
                  <RedStampSvg line1={f.sign.stampTop1} line2={f.sign.stampTop2} midText={f.sign.stampMid} />
                ) : (
                  <span className="size-12 shrink-0 rounded-full border-2 border-dashed border-line-strong/60 sm:size-14" aria-hidden="true" />
                )}
              </button>
            </div>

            {/* Right control & VietQR deposit card (fixed height across signed states for CLS = 0) */}
            <div className="flex flex-col gap-4">
              <div className="rounded-lg border border-line bg-bg p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-semibold text-fg">
                    <Landmark className="size-4 text-ok" aria-hidden="true" />
                    {f.sign.vietqrTitle}
                  </span>
                  <Chip tone={signed ? 'ok' : 'neutral'}>{f.sign.vietqrBadge}</Chip>
                </div>
                <div className="mt-4 flex items-center gap-4">
                  <div
                    className={`relative flex size-20 shrink-0 items-center justify-center rounded-md border border-line bg-surface p-2 transition-opacity ${
                      signed ? 'text-fg opacity-100' : 'text-subtle opacity-45'
                    }`}
                  >
                    <MiniQrSvg className="size-full" />
                  </div>
                  <div className="min-w-0 space-y-1.5">
                    <div className="num text-lg font-semibold text-fg">{f.sign.vietqrAmount}</div>
                    <code className="inline-block rounded-sm border border-line bg-surface px-2 py-0.5 font-mono text-xs text-muted">
                      {f.sign.vietqrCode}
                    </code>
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setSigned((v) => !v)}
                className={`inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md px-4 text-sm font-medium transition-colors ${
                  signed
                    ? 'border border-line-strong/70 bg-surface text-fg hover:bg-surface-2'
                    : 'bg-accent text-accent-fg hover:bg-accent/90'
                }`}
              >
                {signed ? (
                  <>
                    <RotateCcw className="size-4" aria-hidden="true" />
                    {f.sign.ctaReset}
                  </>
                ) : (
                  <>
                    <PenLine className="size-4" aria-hidden="true" />
                    {f.sign.ctaSign}
                  </>
                )}
              </button>
            </div>
          </div>
        ) : null}

        {activeTab === 'qr' ? (
          <div
            id="esign-panel-qr"
            role="tabpanel"
            aria-labelledby="esign-tab-qr"
            className="grid items-center gap-6 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.1fr)]"
          >
            {/* Left: Counter QR Kiosk with full-height animated scan beam */}
            <div className="flex flex-col items-center rounded-lg border border-line bg-bg p-5 text-center">
              <div className="flex w-full items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-sm font-semibold text-fg">
                  <QrCode className="size-4 text-accent-ink" aria-hidden="true" />
                  {f.qr.kioskTitle}
                </span>
                <Chip tone="accent">{f.qr.kioskBadge}</Chip>
              </div>
              <div className="relative mt-5 flex size-36 items-center justify-center overflow-hidden rounded-xl border-2 border-accent/50 bg-surface p-4 text-fg">
                <MiniQrSvg className="size-full" />
                <div className="pointer-events-none absolute inset-2 overflow-hidden" aria-hidden="true">
                  <div className="esign-scan-beam absolute inset-0">
                    <div className="h-1 w-full rounded-full bg-accent opacity-85" />
                  </div>
                </div>
              </div>
              <code className="mt-4 rounded-sm border border-line bg-surface px-2.5 py-0.5 font-mono text-xs text-muted">
                {f.qr.kioskUrl}
              </code>
            </div>

            {/* Center: Full-width animated packet connector */}
            <div className="hidden w-14 flex-col items-center justify-center md:flex" aria-hidden="true">
              <div className="relative flex h-4 w-full items-center overflow-hidden">
                <div className="h-0.5 w-full rounded-full bg-line" />
                <div className="esign-packet-flow absolute inset-0 flex items-center">
                  <span className="size-2 rounded-full bg-accent" />
                </div>
              </div>
            </div>

            {/* Right: iPhone frame mockup with CCCD SVG illustration */}
            <div className="mx-auto w-full max-w-[300px] rounded-[28px] border-2 border-line-strong/80 bg-surface-2 p-3">
              <div className="mx-auto mb-2.5 h-1.5 w-14 rounded-full bg-line-strong/60" aria-hidden="true" />
              <div className="rounded-2xl border border-line bg-surface p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-fg">{f.qr.cccdTitle}</span>
                  <Chip tone="ok">{f.qr.otpBadge}</Chip>
                </div>

                {/* Vietnamese CCCD card SVG illustration */}
                <div className="mt-3 rounded-lg border border-line bg-bg p-3">
                  <div className="flex items-center gap-3">
                    <div className="flex size-12 shrink-0 items-center justify-center rounded-md border border-line bg-surface-2 text-muted" aria-hidden="true">
                      <UserRound className="size-6" />
                    </div>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <svg viewBox="0 0 24 18" className="h-4 w-5 text-warn" fill="none" aria-hidden="true">
                          <rect x="1" y="1" width="22" height="16" rx="3" stroke="currentColor" strokeWidth="1.6" />
                          <path d="M8 1v16M16 1v16M1 9h22" stroke="currentColor" strokeWidth="1.2" />
                        </svg>
                        <code className="font-mono text-xs font-semibold text-fg">{f.qr.cccdMask}</code>
                      </div>
                      <div className="h-2 w-4/5 rounded-full bg-line-strong/60" aria-hidden="true" />
                      <div className="h-1.5 w-3/5 rounded-full bg-line" aria-hidden="true" />
                    </div>
                  </div>
                </div>

                <div className="mt-3 flex items-center justify-between gap-2">
                  <Chip tone="ok">
                    <ShieldCheck className="size-3.5" aria-hidden="true" />
                    {f.qr.gpsBadge}
                  </Chip>
                  <span className="inline-flex size-6 items-center justify-center rounded-full bg-ok-soft text-ok" aria-hidden="true">
                    <Check className="size-3.5" strokeWidth={2.5} />
                  </span>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {activeTab === 'vy' ? (
          <div
            id="esign-panel-vy"
            role="tabpanel"
            aria-labelledby="esign-tab-vy"
            className="grid items-center gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.95fr)]"
          >
            {/* Left: Visual A4 canvas with animated scanner sweep & interactive clause state */}
            <div className="rounded-lg border border-line bg-bg p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
                <span className="text-xs font-semibold text-fg sm:text-sm">{f.docTitle}</span>
                <Chip tone={vyApplied ? 'ok' : 'warn'}>
                  {vyApplied ? <Check className="size-3" strokeWidth={3} aria-hidden="true" /> : <Sparkles className="size-3" aria-hidden="true" />}
                  {vyApplied ? f.vy.passBadge : f.vy.reviewBadge}
                </Chip>
              </div>
              <div className="mt-4 space-y-2.5">
                <div className="h-2.5 w-1/3 rounded-full bg-line-strong/60" aria-hidden="true" />
                <div className="h-2 w-full rounded-full bg-line" aria-hidden="true" />
                <div className="h-2 w-5/6 rounded-full bg-line" aria-hidden="true" />

                {/* Highlighted clause bar with animated scanner sweep */}
                <div
                  className={`relative overflow-hidden rounded-md border p-3 transition-colors ${
                    vyApplied ? 'border-ok/50 bg-ok-soft' : 'border-warn/50 bg-warn-soft'
                  }`}
                >
                  {!vyApplied ? (
                    <div
                      className="esign-clause-sweep pointer-events-none absolute inset-0 bg-accent-soft/60"
                      aria-hidden="true"
                    />
                  ) : null}
                  <div className="relative flex flex-wrap items-center justify-between gap-2">
                    <span className={`text-xs font-semibold ${vyApplied ? 'text-ok' : 'text-warn'}`}>
                      {vyApplied ? f.vy.appliedBadge : f.vy.riskBadge}
                    </span>
                    <span className="text-xs font-medium text-fg">{f.vy.riskRule}</span>
                  </div>
                  <div
                    className={`relative mt-2 h-2 w-3/4 rounded-full ${vyApplied ? 'bg-ok/35' : 'bg-warn/30'}`}
                    aria-hidden="true"
                  />
                </div>

                <div className="h-2 w-11/12 rounded-full bg-line" aria-hidden="true" />
                <div className="h-2 w-2/3 rounded-full bg-line" aria-hidden="true" />
              </div>
            </div>

            {/* Right: Interactive Vy suggestion toggle + VietQR Finance handoff */}
            <div className="flex flex-col gap-4">
              <div className="rounded-lg border border-dashed border-accent/60 bg-accent-soft/40 p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-accent-ink">
                    <Sparkles className="size-4" aria-hidden="true" />
                    {vyApplied ? f.vy.badgePass : f.vy.badgeReview}
                  </span>
                  <Chip tone={vyApplied ? 'ok' : 'warn'}>{f.vy.riskRule}</Chip>
                </div>
                <button
                  type="button"
                  onClick={() => setVyApplied((v) => !v)}
                  aria-pressed={vyApplied}
                  className={`mt-3 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md px-3.5 text-xs font-medium transition-colors sm:text-sm ${
                    vyApplied
                      ? 'border border-line-strong/70 bg-surface text-fg hover:bg-surface-2'
                      : 'bg-accent text-accent-fg hover:bg-accent/90'
                  }`}
                >
                  {vyApplied ? (
                    <>
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      {f.vy.undoBtn}
                    </>
                  ) : (
                    <>
                      <Check className="size-4" strokeWidth={2.5} aria-hidden="true" />
                      {f.vy.applyBtn}
                    </>
                  )}
                </button>
              </div>

              <div className="flex items-center gap-3.5 rounded-lg border border-line bg-bg p-4">
                <div className="flex size-16 shrink-0 items-center justify-center rounded-md border border-line bg-surface p-1.5 text-fg">
                  <MiniQrSvg className="size-full" />
                </div>
                <div className="min-w-0 space-y-1.5">
                  <span className="block text-xs font-semibold text-fg">{f.vy.financeBadge}</span>
                  <code className="inline-block rounded-sm border border-line bg-surface px-2 py-0.5 font-mono text-xs text-muted">
                    {f.vy.vietqrCode}
                  </code>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </figure>
  );
}
