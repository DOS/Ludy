// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import { Bot, Check, ListChecks, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Dictionary } from '../../content/vi';
import {
  getOrgConnectorHighlight,
  nextOrgFlowStep,
  ORG_FLOW_INTERVAL_MS,
  ORG_FLOW_ORDER,
  shouldAutoCycleOrgFlow,
  type OrgPanelId,
} from './org-chart-flow';
import { Chip, toneOf } from './ui';

type Agents = Dictionary['agents'];
type OrgNode = Agents['nodes'][number];
type OrgPanel = Agents['panels'][OrgPanelId];

function NodeCard({ node, selected, onSelect, a }: { node: OrgNode; selected: boolean; onSelect: () => void; a: Agents }) {
  const isAgent = node.kind === 'agent';
  const isTasks = node.kind === 'tasks';
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      // Opaque and stacked over the connector lines behind it; test/a11y.spec.ts reads this name (#1657).
      data-org-node=""
      data-org-node-id={node.id}
      className={`relative z-10 mx-auto flex w-full max-w-[210px] min-w-0 flex-col gap-2 rounded-lg border bg-surface p-2 text-left transition-colors sm:p-3 lg:p-2 ${
        isAgent ? 'border-dashed border-accent/70' : 'border-line-strong/50'
      } ${selected ? 'outline-2 outline-offset-2 outline-accent' : 'hover:bg-surface-2'}`}
    >
      {node.avatar ? (
        <span className="flex flex-col items-start gap-1.5 sm:flex-row sm:items-center sm:gap-2.5">
          <img
            src={node.avatar}
            alt=""
            width={40}
            height={40}
            className="size-8 shrink-0 rounded-full border border-line object-cover sm:size-10"
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            {/* A word longer than a phone's narrow card (Accounting) breaks, hyphenated where the language allows (#1657). */}
            <span className="min-w-0 text-[13px] leading-tight font-semibold hyphens-auto [overflow-wrap:anywhere] sm:text-sm">{node.name}</span>
            <span className="text-[11px] leading-snug text-subtle hyphens-auto [overflow-wrap:anywhere] sm:text-xs">{node.role}</span>
          </span>
        </span>
      ) : (
        <>
          <span className="flex items-center gap-2">
            {isAgent ? (
              <Bot className="size-4 shrink-0 text-accent-ink" aria-hidden="true" />
            ) : isTasks ? (
              <ListChecks className="size-4 shrink-0 text-muted" aria-hidden="true" />
            ) : null}
            {/* A word longer than a phone's narrow card (Accounting) breaks, hyphenated where the language allows (#1657). */}
            <span className="min-w-0 text-[13px] leading-tight font-semibold hyphens-auto [overflow-wrap:anywhere] sm:text-sm">{node.name}</span>
          </span>
          <span className="text-[11px] leading-snug text-subtle sm:text-xs">{node.role}</span>
        </>
      )}
      {node.budget ? (
        <span className="flex flex-col gap-1">
          <span className="h-1 rounded-full bg-surface-2">
            <span className="block h-full rounded-full bg-accent" style={{ width: `${node.budget.pct}%` }} />
          </span>
          <span className="flex items-center justify-between gap-1 text-[11px] text-subtle">
            <span className="num">{node.budget.pct}%</span>
            <span className="rounded-sm border border-accent/50 px-1 font-medium text-accent-ink">{node.budget.risk}</span>
          </span>
        </span>
      ) : null}
      {node.chip ? (
        <Chip tone={toneOf(node.chip.tone)} wrap compact className="self-start leading-snug [overflow-wrap:break-word]">
          {node.chip.tone === 'ok' ? <Check className="size-2.5 shrink-0 sm:size-3" strokeWidth={3} aria-hidden="true" /> : null}
          <span className="min-w-0">{node.chip.label}</span>
        </Chip>
      ) : null}
      <span className="sr-only">{a.hint}</span>
    </button>
  );
}

function OrgPanelContent({ node, panel, a }: { node: OrgNode; panel: OrgPanel; a: Agents }) {
  return (
    <>
      <div className="text-xs text-subtle lg:-mb-0.5">{panel.kicker}</div>
      {/* A panel of the product, not a section of the page: a heading here broke the page's outline (h1 then h3). */}
      <p className="font-display text-xl font-semibold lg:text-lg">{panel.title}</p>
      <p className="mt-1 text-sm text-muted lg:text-[13px] lg:leading-snug">{panel.sub}</p>
      {node.budget ? (
        <div className="mt-4 rounded-md border border-line p-3 lg:mt-3 lg:p-2.5">
          <div className="flex items-center justify-between gap-2 text-xs text-subtle">
            {a.budget}
            <span className="flex items-center gap-2">
              {a.risk}
              <span className="rounded-sm border border-accent/50 px-1 font-medium text-accent-ink">{node.budget.risk}</span>
            </span>
          </div>
          <div className="num mt-1 font-mono text-[13px] text-fg">
            {node.budget.used} / {node.budget.total}
          </div>
          <div className="mt-2 h-1.5 rounded-full bg-surface-2">
            <div className="h-full rounded-full bg-accent" style={{ width: `${node.budget.pct}%` }} />
          </div>
        </div>
      ) : null}
      <div className="mt-5 text-xs text-subtle lg:mt-3">{a.waitingFor}</div>
      <ul className="mt-2 flex flex-col gap-2 lg:gap-1.5">
        {panel.items.map((item) => (
          <li
            key={item.title}
            className={`rounded-md border border-line p-3 lg:px-3 lg:py-2 ${item.tone === 'warn' ? 'shadow-[inset_2px_0_0_var(--warn)]' : item.tone === 'ok' ? 'shadow-[inset_2px_0_0_var(--ok)]' : ''}`}
          >
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm font-medium">{item.title}</span>
              {item.amount ? <span className="num shrink-0 font-mono text-[13px]">{item.amount}</span> : null}
            </div>
            <div className="text-xs text-subtle">{item.sub}</div>
            <div className="mt-2 flex flex-wrap items-center gap-2 lg:mt-1">
              <Chip tone={toneOf(item.tone)} wrap>
                {item.tone === 'warn' ? <TriangleAlert className="size-3 shrink-0" aria-hidden="true" /> : null}
                {item.chip}
              </Chip>
              {item.note ? <span className="text-xs text-subtle">{item.note}</span> : null}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

// The agents section's org chart: people and agents in their positions. Auto-cycles through the org flow when visible
// and motion is allowed; hovering, focusing, or clicking a position pauses cycling without layout shift.
export function OrgChart({ dict }: { dict: Dictionary }) {
  const a = dict.agents;
  const containerRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<OrgPanelId>('acc');
  const [inView, setInView] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [isHovering, setIsHovering] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [userPinned, setUserPinned] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncMotion = () => setReducedMotion(mql.matches);
    syncMotion();
    mql.addEventListener('change', syncMotion);
    return () => mql.removeEventListener('change', syncMotion);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setInView(entry.isIntersecting);
      },
      { threshold: 0.2 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isAutoCycling = shouldAutoCycleOrgFlow({
    inView,
    reducedMotion,
    isHovering,
    isFocused,
    userPinned,
  });

  useEffect(() => {
    if (!isAutoCycling) return;
    const timer = window.setInterval(() => {
      setSelected((current) => nextOrgFlowStep(current));
    }, ORG_FLOW_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isAutoCycling]);

  const byId = Object.fromEntries(a.nodes.map((n) => [n.id, n])) as Record<OrgPanelId, OrgNode>;
  const flow = getOrgConnectorHighlight(selected);
  const handleSelect = (id: OrgPanelId) => {
    setSelected(id);
    setUserPinned(true);
  };
  const node = (id: OrgPanelId) => (
    <NodeCard node={byId[id]} selected={selected === id} onSelect={() => handleSelect(id)} a={a} />
  );
  const topPulseLeft =
    flow.topPulse === 'left' ? 'left-[16.667%]' : flow.topPulse === 'right' ? 'left-[83.333%]' : 'left-1/2';

  return (
    <div
      ref={containerRef}
      data-org-chart=""
      data-org-active={selected}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') setIsHovering(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'touch') setIsHovering(false);
      }}
      onFocus={() => setIsFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) {
          setIsFocused(false);
        }
      }}
      className="grid overflow-hidden rounded-lg border border-line bg-surface lg:grid-cols-[minmax(0,1fr)_360px]"
    >
      <div className="flex min-w-0 flex-col border-b border-line lg:border-r lg:border-b-0">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 lg:px-4 lg:py-2.5">
          <div className="text-sm">
            <span className="font-semibold">{a.chartTitle}</span> <span className="text-subtle">{a.chartSub}</span>
          </div>
          <div className="flex items-center gap-3 text-xs text-muted">
            <span className="flex items-center gap-1.5">
              <span className="size-3 rounded-sm border border-line-strong" aria-hidden="true" />
              {a.legendPerson}
            </span>
            <span className="flex items-center gap-1.5">
              <span className="size-3 rounded-sm border border-dashed border-accent" aria-hidden="true" />
              {a.legendAgent}
            </span>
          </div>
        </div>
        {/* Text on the dot grid sits on the card's own surface (#1657): a dot never falls behind a letter, so the
            contrast is text-subtle on surface, as everywhere else on the card. */}
        <div className="canvas-dots flex flex-1 flex-col justify-center px-1.5 py-6 sm:px-6 sm:py-8 lg:py-3.5">
          <p className="mx-auto mb-5 w-fit bg-surface px-2 text-center text-xs text-subtle lg:mb-2">{a.hint}</p>
          <div className="grid grid-cols-3 gap-x-1.5 sm:gap-x-4">
            <div className="col-span-3">{node('tuan')}</div>
            {/* Director to the two managers */}
            <div className="relative col-span-3 h-8 lg:h-5" aria-hidden="true">
              <span className={`absolute top-0 left-1/2 h-1/2 w-px transition-colors ${flow.topTrunk ? 'bg-accent' : 'bg-line-strong'}`} />
              <span className={`absolute top-1/2 right-1/2 left-[16.667%] h-px transition-colors ${flow.topLeftBar ? 'bg-accent' : 'bg-line-strong'}`} />
              <span className={`absolute top-1/2 right-[16.667%] left-1/2 h-px transition-colors ${flow.topRightBar ? 'bg-accent' : 'bg-line-strong'}`} />
              <span className={`absolute top-1/2 left-[16.667%] h-1/2 w-px transition-colors ${flow.topLeftDrop ? 'bg-accent' : 'bg-line-strong'}`} />
              <span className={`absolute top-1/2 right-[16.667%] h-1/2 w-px transition-colors ${flow.topRightDrop ? 'bg-accent' : 'bg-line-strong'}`} />
              {flow.topPulse !== 'none' ? (
                <span
                  data-org-flow-dot={`top-${flow.topPulse}`}
                  className={`org-flow-pulse pointer-events-none absolute top-1/2 ${topPulseLeft} size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-4 ring-accent/20`}
                />
              ) : null}
            </div>
            {node('lan')}
            <div />
            {node('minh')}
            {/* Managers to their agents: dashed, the path a proposal travels up */}
            <div className="relative col-span-3 h-14 lg:h-9" aria-hidden="true">
              <span className={`absolute top-0 left-[16.667%] h-full border-l border-dashed transition-colors ${flow.leftAgentLine ? 'border-accent' : 'border-accent/35'}`} />
              <span className={`absolute top-0 left-[83.333%] h-full border-l border-dashed transition-colors ${flow.rightAgentLine ? 'border-accent' : 'border-accent/35'}`} />
              {flow.leftTravelDot ? (
                <span
                  data-org-flow-dot="left"
                  className="travel-up pointer-events-none absolute top-0 left-[16.667%] size-2 rounded-full bg-accent ring-4 ring-accent/20"
                />
              ) : null}
              {flow.rightTravelDot ? (
                <span
                  data-org-flow-dot="right"
                  className="travel-up pointer-events-none absolute top-0 left-[83.333%] size-2 rounded-full bg-accent ring-4 ring-accent/20"
                />
              ) : null}
              <span className="absolute top-1/2 left-1/2 hidden -translate-x-1/2 -translate-y-1/2 bg-surface px-1.5 text-[11px] whitespace-nowrap text-subtle sm:block">{a.edgeLabel}</span>
            </div>
            <div className="relative col-span-3 grid grid-cols-3 gap-x-1.5 sm:gap-x-4">
              <span
                className={`absolute top-1/2 right-[16.667%] left-[16.667%] border-t border-dashed transition-colors ${flow.tasksLine ? 'border-accent' : 'border-line-strong'}`}
                aria-hidden="true"
              />
              {flow.tasksPulse ? (
                <>
                  <span
                    data-org-flow-dot="tasks-left"
                    className="org-flow-pulse pointer-events-none absolute top-1/2 left-[33.333%] z-0 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-4 ring-accent/20"
                    aria-hidden="true"
                  />
                  <span
                    data-org-flow-dot="tasks-right"
                    className="org-flow-pulse pointer-events-none absolute top-1/2 left-[66.667%] z-0 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-4 ring-accent/20"
                    aria-hidden="true"
                  />
                </>
              ) : null}
              {node('acc')}
              {node('tasks')}
              {node('social')}
            </div>
          </div>
        </div>
      </div>

      {/* All 6 panels share one grid cell so the right column responsively reserves the tallest panel height in VI and EN
          with zero layout shift when switching or auto-cycling positions (#13228). */}
      <div data-org-detail="" className="grid min-w-0 p-5 lg:p-3.5" aria-live={userPinned ? 'polite' : 'off'}>
        {ORG_FLOW_ORDER.map((id) => {
          const isActive = selected === id;
          return (
            <div
              key={id}
              data-org-panel={id}
              data-active={isActive ? 'true' : 'false'}
              aria-hidden={isActive ? undefined : true}
              className={`min-w-0 [grid-area:1/1] ${
                isActive
                  ? 'visible relative z-10 opacity-100 motion-safe:transition-opacity motion-safe:duration-200'
                  : 'invisible pointer-events-none z-0 opacity-0 select-none'
              }`}
            >
              <OrgPanelContent node={byId[id]} panel={a.panels[id]} a={a} />
            </div>
          );
        })}
      </div>
    </div>
  );
}
