// SPDX-License-Identifier: AGPL-3.0-only
import {
  Calculator,
  FileSignature,
  Inbox,
  Lock,
  Megaphone,
  ShieldCheck,
  Sparkles,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { CoworkerKey } from '../../content/roster';
import type { Dictionary } from '../../content/vi';
import { Chip, Section, SectionHead } from './ui';

const COWORKER_ICONS: Record<CoworkerKey, LucideIcon> = {
  gm: Sparkles,
  finance: Calculator,
  marketing: Megaphone,
  sales: Inbox,
  hr: Users,
  sign: FileSignature,
  system: Lock,
};

type MatrixTier = Dictionary['agents']['matrix']['rows'][number]['tier'];

const TIER_META: Record<MatrixTier, { icon: LucideIcon; tone: 'accent' | 'ok' | 'warn' }> = {
  autonomous: { icon: Sparkles, tone: 'accent' },
  approval: { icon: ShieldCheck, tone: 'ok' },
  locked: { icon: Lock, tone: 'warn' },
};

// AI team governance: compact 6-coworker strip (Vy lead + Ly, Uy, Dy, My, Ty)
// and a single scannable visual permission/guardrail matrix.
export function Agents({ dict }: { dict: Dictionary }) {
  const a = dict.agents;
  const m = a.matrix;

  return (
    <Section id="agents" labelledBy="agents-title" tinted>
      <SectionHead id="agents-title" title={a.team.title} lead={a.team.lead} />

      <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
        {a.team.members.map((member) => {
          const Icon = COWORKER_ICONS[member.key] ?? Sparkles;
          const isLead = member.key === 'gm';
          return (
            <li
              key={member.key}
              className={`flex min-w-0 flex-col rounded-xl border p-3 sm:p-3.5 ${
                isLead
                  ? 'border-accent bg-surface shadow-[inset_0_2px_0_var(--accent)]'
                  : 'border-dashed border-line-strong/70 bg-surface'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <Icon
                    className={`size-4 shrink-0 ${isLead ? 'text-accent-ink' : 'text-muted'}`}
                    aria-hidden="true"
                  />
                  <span className="font-display text-base font-semibold text-fg">{member.name}</span>
                </span>
                <Chip tone={isLead ? 'accent' : 'neutral'}>{member.domain}</Chip>
              </div>
              <p className="mt-1.5 text-xs font-medium text-fg">{member.role}</p>
              <p className="mt-1 text-xs leading-snug text-muted">{member.scope}</p>
            </li>
          );
        })}
      </ul>

      <p className="mt-3 text-xs text-muted">{a.team.leadNote}</p>

      <div className="mt-8 overflow-hidden rounded-xl border border-line bg-surface">
        <div className="flex flex-col gap-3 border-b border-line bg-surface-2 px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <h3 id="agents-rules-title" className="font-display text-lg font-semibold text-fg">
              {m.title}
            </h3>
            <p className="mt-0.5 text-sm text-muted">{m.lead}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(['autonomous', 'approval', 'locked'] as const).map((tier) => {
              const { icon: TierIcon, tone } = TIER_META[tier];
              return (
                <Chip key={tier} tone={tone}>
                  <TierIcon className="size-3 shrink-0" aria-hidden="true" />
                  {m.tiers[tier]}
                </Chip>
              );
            })}
          </div>
        </div>

        <ul className="divide-y divide-line">
          {m.rows.map((row) => {
            const { icon: TierIcon, tone } = TIER_META[row.tier];
            return (
              <li
                key={row.action}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5"
              >
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                  <span className="text-sm font-medium text-fg">{row.action}</span>
                  <span className="text-xs font-medium text-muted">{row.owner}</span>
                </div>
                <div className="shrink-0">
                  <Chip tone={tone}>
                    <TierIcon className="size-3 shrink-0" aria-hidden="true" />
                    {m.tiers[row.tier]}
                  </Chip>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </Section>
  );
}
