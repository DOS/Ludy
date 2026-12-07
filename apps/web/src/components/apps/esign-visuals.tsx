// SPDX-License-Identifier: AGPL-3.0-only
// Visual-first SVG and CSS micro-motion illustrations for the 6 Ludy eSign feature groups (/esign).
// Pure Server Components using semantic design tokens and currentColor; no headings inside figures.
import {
  ArrowRight,
  Check,
  FileText,
  KeyRound,
  Landmark,
  MessageCircle,
  PenLine,
  QrCode,
  ShieldCheck,
  Sparkles,
  Stamp,
  UserRound,
  Webhook,
} from 'lucide-react';
import type { EsignCopy } from '../../content/esign-vi';
import type { Dictionary } from '../../content/vi';
import { Chip } from '../landing/ui';

type Props = { dict: Dictionary; copy: EsignCopy };

function FigureHeader({ title, sub, sample }: { title: string; sub: string; sample: string }) {
  return (
    <figcaption className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-4 py-3">
      <span className="text-sm font-semibold text-fg">{title}</span>
      <span className="text-xs text-subtle">{sub}</span>
      <span className="sr-only">{sample}</span>
    </figcaption>
  );
}

function QrMatrixSvg({ className = 'size-20' }: { className?: string }) {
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
      <rect x="26" y="26" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="3" />
      <rect x="30" y="30" width="4" height="4" rx="0.5" fill="currentColor" />
      <rect x="44" y="26" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="54" y="26" width="5" height="5" rx="1" fill="currentColor" />
      <rect x="44" y="35" width="15" height="5" rx="1" fill="currentColor" />
      <rect x="26" y="46" width="13" height="5" rx="1" fill="currentColor" />
      <rect x="44" y="46" width="16" height="5" rx="1" fill="currentColor" />
      <rect x="26" y="55" width="7" height="5" rx="1" fill="currentColor" />
      <rect x="38" y="55" width="10" height="5" rx="1" fill="currentColor" />
      <rect x="53" y="55" width="7" height="5" rx="1" fill="currentColor" />
    </svg>
  );
}

// Group 1: Visual .docx -> PDF A4 document pair with animated arrow pulse and 3 floating field badges.
export function IntakeAndTemplatesVisual({ copy }: Props) {
  const f = copy.fragments.templatesAndDrafting;
  return (
    <figure className="rounded-xl border border-line bg-bg">
      <FigureHeader title={f.title} sub={f.sub} sample={copy.fragments.sample} />
      <div className="p-5">
        <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.15fr)]">
          {/* Source .docx sheet */}
          <div className="rounded-lg border border-line bg-surface p-3.5">
            <div className="flex items-center justify-between gap-2">
              <FileText className="size-4 text-accent-ink" aria-hidden="true" />
              <code className="rounded-sm bg-accent-soft px-2 py-0.5 font-mono text-[11px] font-semibold text-accent-ink">
                {f.docxCode}
              </code>
            </div>
            <div className="mt-3 space-y-2" aria-hidden="true">
              <div className="h-2 w-2/3 rounded-full bg-line-strong/60" />
              <div className="h-1.5 w-full rounded-full bg-line" />
              <div className="h-1.5 w-5/6 rounded-full bg-line" />
              <div className="h-1.5 w-3/4 rounded-full bg-line" />
            </div>
          </div>

          {/* Animated flow arrow */}
          <div className="flex items-center justify-center" aria-hidden="true">
            <div className="relative flex h-8 w-12 items-center justify-center">
              <div className="h-0.5 w-full rounded-full bg-line" />
              <div className="esign-packet-flow absolute inset-0 flex items-center">
                <span className="size-2 rounded-full bg-accent" />
              </div>
              <ArrowRight className="absolute right-0 size-4 text-accent-ink" />
            </div>
          </div>

          {/* Target PDF A4 sheet with 3 floating visual field badges */}
          <div className="rounded-lg border border-line-strong/70 bg-surface p-3.5">
            <div className="flex items-center justify-between gap-2">
              <code className="rounded-sm bg-ok-soft px-2 py-0.5 font-mono text-[11px] font-semibold text-ok">
                {f.pdfCode}
              </code>
              <code className="rounded-sm border border-line bg-bg px-1.5 py-0.5 font-mono text-[11px] text-fg">
                {f.vatCode}
              </code>
            </div>
            <div className="mt-3 space-y-2" aria-hidden="true">
              <div className="h-2 w-1/2 rounded-full bg-line-strong/60" />
              <div className="h-1.5 w-full rounded-full bg-line" />
              <div className="h-1.5 w-4/5 rounded-full bg-line" />
            </div>
            <div className="mt-3.5 flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-md border border-accent/50 bg-accent-soft/60 px-2 py-1 text-[11px] font-medium text-accent-ink">
                <PenLine className="size-3" aria-hidden="true" />
                {f.sigBadge}
              </span>
              <span className="inline-flex items-center gap-1 rounded-md border border-bad/40 bg-bg px-2 py-1 text-[11px] font-medium text-bad">
                <Stamp className="size-3" aria-hidden="true" />
                {f.stampBadge}
              </span>
            </div>
          </div>
        </div>

        {/* 6 compact starter template pills */}
        <ul className="mt-4 flex flex-wrap gap-1.5 border-t border-line pt-3.5 text-xs">
          {f.starterKinds.map((kind) => (
            <li key={kind} className="rounded-full border border-line bg-surface px-2.5 py-0.5 text-muted">
              {kind}
            </li>
          ))}
        </ul>
      </div>
    </figure>
  );
}

// Group 2: Compact Zalo chat bubble illustration paired side-by-side with SVG VietQR matrix.
export function HandoffsVisual({ copy }: Props) {
  const f = copy.fragments.handoffs;
  return (
    <figure className="rounded-xl border border-line bg-bg">
      <FigureHeader title={f.title} sub={f.sub} sample={copy.fragments.sample} />
      <div className="grid gap-4 p-5 sm:grid-cols-2">
        {/* Zalo OA chat bubble illustration */}
        <div className="flex flex-col justify-between rounded-lg border border-line bg-surface p-3.5">
          <div className="flex items-center justify-between gap-2 border-b border-line pb-2.5">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-fg">
              <MessageCircle className="size-3.5 text-accent-ink" aria-hidden="true" />
              {f.zaloHeader}
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-ok">
              <span className="size-2 rounded-full bg-ok" aria-hidden="true" />
              {f.zaloLive}
            </span>
          </div>
          <div className="mt-3 rounded-lg rounded-tl-sm border border-accent/40 bg-accent-soft/40 p-3">
            <span className="block text-xs font-semibold text-fg">{f.zaloCardTitle}</span>
            <div className="mt-2 space-y-1.5" aria-hidden="true">
              <div className="h-1.5 w-4/5 rounded-full bg-line-strong/50" />
              <div className="h-1.5 w-3/5 rounded-full bg-line" />
            </div>
            <span
              className="mt-3 inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-2.5 text-[11px] font-medium text-accent-fg"
              aria-hidden="true"
            >
              <PenLine className="size-3" />
              {f.zaloCta}
            </span>
          </div>
        </div>

        {/* Side-by-side SVG VietQR matrix */}
        <div className="flex flex-col items-center justify-between rounded-lg border border-line bg-surface p-3.5 text-center">
          <div className="flex w-full items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-fg">
              <Landmark className="size-3.5 text-ok" aria-hidden="true" />
              {f.vietqrTitle}
            </span>
            <Chip tone="ok">{f.vietqrBanks}</Chip>
          </div>
          <div className="my-3 rounded-lg border border-line bg-bg p-2.5 text-fg">
            <QrMatrixSvg className="size-20" />
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <code className="rounded-sm border border-line bg-bg px-2 py-0.5 font-mono text-[11px] text-muted">
              {f.vietqrCode}
            </code>
            <Chip tone="ok">
              <Check className="size-3" strokeWidth={3} aria-hidden="true" />
              {f.vietqrBadge}
            </Chip>
          </div>
        </div>
      </div>
    </figure>
  );
}

// Group 3: iPhone silhouette showing counter QR with animated scan beam + illustrated Vietnamese CCCD card SVG.
export function CeremonyVisual({ copy }: Props) {
  const f = copy.fragments.ceremony;
  return (
    <figure className="rounded-xl border border-line bg-bg">
      <FigureHeader title={f.title} sub={f.sub} sample={copy.fragments.sample} />
      <div className="grid items-center gap-4 p-5 sm:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
        {/* Counter QR with scan beam */}
        <div className="flex flex-col items-center rounded-lg border border-line bg-surface p-4">
          <Chip tone="accent">
            <QrCode className="size-3" aria-hidden="true" />
            {f.qrBadge}
          </Chip>
          <div className="relative mt-3 flex size-24 items-center justify-center overflow-hidden rounded-lg border border-accent/50 bg-bg p-2.5 text-fg">
            <QrMatrixSvg className="size-full" />
            <div className="pointer-events-none absolute inset-1.5 overflow-hidden" aria-hidden="true">
              <div className="esign-scan-beam absolute inset-0">
                <div className="h-0.5 w-full rounded-full bg-accent opacity-85" />
              </div>
            </div>
          </div>
          <code className="mt-2.5 font-mono text-[11px] text-muted">{f.qrUrl}</code>
        </div>

        {/* Realistic iPhone silhouette with CCCD card SVG */}
        <div className="mx-auto w-full max-w-[260px] rounded-[24px] border-2 border-line-strong/80 bg-surface-2 p-2.5">
          <div className="mx-auto mb-2 h-1 w-12 rounded-full bg-line-strong/60" aria-hidden="true" />
          <div className="rounded-2xl border border-line bg-surface p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-fg">{f.cccdLabel}</span>
              <code className="font-mono text-[11px] text-fg">{f.cccdMask}</code>
            </div>
            <div className="mt-2.5 flex items-center gap-2.5 rounded-md border border-line bg-bg p-2.5">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-sm border border-line bg-surface-2 text-muted" aria-hidden="true">
                <UserRound className="size-5" />
              </div>
              <div className="min-w-0 flex-1 space-y-1.5" aria-hidden="true">
                <svg viewBox="0 0 24 16" className="h-3.5 w-5 text-warn" fill="none">
                  <rect x="1" y="1" width="22" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.6" />
                  <path d="M8 1v14M16 1v14M1 8h22" stroke="currentColor" strokeWidth="1.2" />
                </svg>
                <div className="h-1.5 w-4/5 rounded-full bg-line-strong/60" />
                <div className="h-1.5 w-1/2 rounded-full bg-line" />
              </div>
            </div>
            <div className="mt-2.5 flex justify-end">
              <Chip tone="ok">
                <ShieldCheck className="size-3" aria-hidden="true" />
                {f.gpsBadge}
              </Chip>
            </div>
          </div>
        </div>
      </div>
    </figure>
  );
}

// Group 4: Prominent SVG Digital Seal / Shield emblem with concentric pulse rings + SHA-256 badge + 3-node timeline.
export function SealingAndVerifyVisual({ copy }: Props) {
  const f = copy.fragments.sealing;
  return (
    <figure className="rounded-xl border border-line bg-bg">
      <FigureHeader title={f.title} sub={f.sub} sample={copy.fragments.sample} />
      <div className="flex flex-col items-center p-5">
        {/* Digital Seal emblem with concentric pulse rings */}
        <div className="relative flex size-28 items-center justify-center">
          <span
            className="esign-pulse-ring pointer-events-none absolute inset-0 rounded-full border-2 border-ok/40"
            aria-hidden="true"
          />
          <span
            className="esign-pulse-ring pointer-events-none absolute inset-3 rounded-full border border-ok/60"
            style={{ animationDelay: '0.8s' }}
            aria-hidden="true"
          />
          <div className="relative flex size-16 items-center justify-center rounded-full border-2 border-ok bg-ok-soft text-ok">
            <ShieldCheck className="size-8" aria-hidden="true" />
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          <Chip tone="ok">
            <Check className="size-3" strokeWidth={3} aria-hidden="true" />
            {f.badge}
          </Chip>
          <code className="rounded-sm border border-line bg-surface px-2 py-0.5 font-mono text-xs text-fg">
            {f.certCode}
          </code>
        </div>

        {/* 3-node visual seal timeline */}
        <ol className="mt-5 grid w-full grid-cols-3 gap-2 border-t border-line pt-4 text-center text-xs">
          {f.nodes.map((node, i) => (
            <li key={node} className="flex flex-col items-center gap-1.5">
              <span
                className="inline-flex size-6 items-center justify-center rounded-full bg-ok-soft text-[11px] font-semibold text-ok"
                aria-hidden="true"
              >
                {i + 1}
              </span>
              <span className="font-medium text-fg">{node}</span>
            </li>
          ))}
        </ol>
      </div>
    </figure>
  );
}

// Group 5: Horizontal renewal timeline graphic + graphic green/red clause diff bars.
export function ObligationsAndPlaybookVisual({ copy }: Props) {
  const f = copy.fragments.obligationsAndPlaybook;
  return (
    <figure className="rounded-xl border border-line bg-bg">
      <FigureHeader title={f.title} sub={f.sub} sample={copy.fragments.sample} />
      <div className="space-y-4 p-5">
        {/* Horizontal renewal timeline track */}
        <div className="rounded-lg border border-line bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-fg">
              <Sparkles className="size-3.5 text-accent-ink" aria-hidden="true" />
              {f.title}
            </span>
            <code className="rounded-sm bg-accent-soft px-2 py-0.5 font-mono text-[11px] font-medium text-accent-ink">
              {f.lineageCode}
            </code>
          </div>
          <div className="relative mt-4">
            <div className="absolute top-2.5 right-6 left-6 h-0.5 bg-line" aria-hidden="true" />
            <ol className="relative grid grid-cols-3 gap-2 text-center text-xs">
              {f.milestones.map((step, i) => (
                <li key={step} className="flex flex-col items-center gap-1.5">
                  <span
                    className={`inline-flex size-5 items-center justify-center rounded-full border-2 ${
                      i === 2
                        ? 'border-ok bg-ok text-bg'
                        : i === 1
                          ? 'border-warn bg-warn-soft text-warn'
                          : 'border-accent bg-accent-soft text-accent-ink'
                    }`}
                    aria-hidden="true"
                  >
                    <Check className="size-3" strokeWidth={3} />
                  </span>
                  <span className="font-medium text-fg">{step}</span>
                </li>
              ))}
            </ol>
          </div>
        </div>

        {/* Graphic red/green clause diff bars */}
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="rounded-lg border border-bad/40 bg-surface p-3">
            <span className="text-xs font-semibold text-bad line-through">{f.diffOld}</span>
            <div className="mt-2 h-2 w-4/5 rounded-full bg-bad/25" aria-hidden="true" />
          </div>
          <div className="rounded-lg border border-ok/50 bg-ok-soft/40 p-3">
            <span className="flex items-center gap-1 text-xs font-semibold text-ok">
              <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
              {f.diffNew}
            </span>
            <div className="mt-2 h-2 w-4/5 rounded-full bg-ok/35" aria-hidden="true" />
          </div>
        </div>
      </div>
    </figure>
  );
}

// Group 6: Animated hub-and-spoke SVG diagram (Ludy eSign hub -> Webhook, REST API, MCP with packet dots).
export function IntegrationsVisual({ copy }: Props) {
  const f = copy.fragments.integrations;
  const icons = [Webhook, KeyRound, Sparkles] as const;
  return (
    <figure className="rounded-xl border border-line bg-bg">
      <FigureHeader title={f.title} sub={f.sub} sample={copy.fragments.sample} />
      <div className="grid items-center gap-4 p-5 sm:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
        {/* Center hub */}
        <div className="flex flex-col items-center justify-center rounded-lg border-2 border-accent/50 bg-accent-soft/40 p-5 text-center">
          <div className="flex size-10 items-center justify-center rounded-full bg-accent text-accent-fg" aria-hidden="true">
            <ShieldCheck className="size-5" />
          </div>
          <span className="mt-2.5 text-sm font-semibold text-fg">{f.hubLabel}</span>
        </div>

        {/* 3 spokes with animated traveling packet dots */}
        <ul className="flex flex-col gap-3">
          {f.nodes.map((node, i) => {
            const Icon = icons[i] ?? Webhook;
            return (
              <li key={node.code} className="flex items-center gap-2.5">
                <div className="relative hidden h-4 w-10 shrink-0 items-center overflow-hidden sm:flex" aria-hidden="true">
                  <div className="h-0.5 w-full rounded-full bg-line" />
                  <div
                    className="esign-packet-flow absolute inset-0 flex items-center"
                    style={{ animationDelay: `${i * 0.6}s` }}
                  >
                    <span className="size-2 rounded-full bg-accent" />
                  </div>
                </div>
                <div className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2.5">
                  <span className="flex items-center gap-2 text-xs font-semibold text-fg">
                    <Icon className="size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
                    <code className="font-mono">{node.code}</code>
                  </span>
                  <code className="rounded-sm bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-muted">
                    {node.meta}
                  </code>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </figure>
  );
}
