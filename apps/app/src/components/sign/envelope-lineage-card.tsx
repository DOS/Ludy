// SPDX-License-Identifier: AGPL-3.0-only
// Compact contract lineage chain card (ancestors + descendants) for the 300px right sidebar on envelope detail (#5662, #6722).
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { signApi, type SignEnvelopeLineageNode } from '../../lib/sign-api.ts';
import { errorMessage } from '../../lib/api.ts';
import { ErrorText } from '../ui.tsx';

export interface EnvelopeLineageCardProps {
  slug: string;
  envelopeId: string;
  parentEnvelopeId?: string | null | undefined;
  onCompareWithPrevious?: ((parentId: string) => void) | undefined;
}

const STATUS_BADGE_VARIANT = {
  draft: 'secondary',
  sent: 'warning',
  in_progress: 'warning',
  completed: 'success',
  declined: 'destructive',
  voided: 'destructive',
  expired: 'outline',
} as const;

export function EnvelopeLineageCard({
  slug,
  envelopeId,
  parentEnvelopeId,
  onCompareWithPrevious,
}: EnvelopeLineageCardProps) {
  const t = useTranslations('sign');

  const lineageQuery = useQuery({
    queryKey: ['sign', 'envelope', 'lineage', envelopeId],
    queryFn: () => signApi.getEnvelopeLineage(envelopeId),
    enabled: Boolean(envelopeId),
  });

  if (lineageQuery.isLoading && !parentEnvelopeId) {
    return null;
  }

  if (lineageQuery.isError) {
    return (
      <Card data-testid="sign-lineage-card">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">{t('lineage.cardTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="text-xs">
          <ErrorText>{errorMessage(lineageQuery.error)}</ErrorText>
        </CardContent>
      </Card>
    );
  }

  const ancestors = lineageQuery.data?.ancestors ?? [];
  const descendants = lineageQuery.data?.descendants ?? [];
  const resolvedParentId = parentEnvelopeId ?? ancestors[0]?.id ?? null;

  if (ancestors.length === 0 && descendants.length === 0 && !resolvedParentId) {
    return null;
  }

  const renderNode = (node: SignEnvelopeLineageNode) => (
    <li key={node.id} className="min-w-0 rounded-md border border-border bg-muted/20 p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {node.relationshipKind ? (
          <Badge variant="outline">{t(`followup.kinds.${node.relationshipKind}`)}</Badge>
        ) : (
          <Badge variant="outline">{t('lineage.rootBadge')}</Badge>
        )}
        <Badge variant={STATUS_BADGE_VARIANT[node.status]}>{t(`statuses.${node.status}`)}</Badge>
      </div>
      <Link
        to="/o/$slug/sign/envelopes/$id"
        params={{ slug, id: node.id }}
        className="mt-1 flex w-full min-w-0 max-md:min-h-11 items-center break-words font-medium text-link hover:underline"
        data-testid={`sign-lineage-link-${node.id}`}
      >
        {node.title}
      </Link>
      {node.certificateCode ? (
        <p className="break-all font-mono text-[11px] text-muted-foreground">{node.certificateCode}</p>
      ) : null}
    </li>
  );

  return (
    <Card data-testid="sign-lineage-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">{t('lineage.cardTitle')}</CardTitle>
        <p className="text-xs text-muted-foreground">{t('lineage.cardHint')}</p>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {resolvedParentId && onCompareWithPrevious ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full max-md:min-h-11"
            onClick={() => onCompareWithPrevious(resolvedParentId)}
            data-testid="lineage-compare-prev-btn"
          >
            {t('lineage.comparePreviousButton')}
          </Button>
        ) : null}

        {ancestors.length > 0 ? (
          <div className="space-y-1.5" data-testid="sign-lineage-ancestors">
            <p className="font-semibold text-muted-foreground">{t('lineage.ancestorsHeading')}</p>
            <ul className="space-y-1.5">{ancestors.map(renderNode)}</ul>
          </div>
        ) : null}

        {descendants.length > 0 ? (
          <div className="space-y-1.5" data-testid="sign-lineage-descendants">
            <p className="font-semibold text-muted-foreground">{t('lineage.descendantsHeading')}</p>
            <ul className="space-y-1.5">{descendants.map(renderNode)}</ul>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
