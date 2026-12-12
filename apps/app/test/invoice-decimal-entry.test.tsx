// SPDX-License-Identifier: AGPL-3.0-only
// What enters the invoice form from data reads back as the same number (#8169): the server sends plain decimals ("1.5", "12500.5"), and a reopened
// draft or a coworker's proposal puts them into the form written the reader's way, so a valid draft can still be saved. English keeps its own marks.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/components/entity-switcher.tsx', () => ({ useChosenEntity: () => ({ legalEntityId: null, ready: true }) }));
vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => Promise.resolve({}), {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions' || prop === 'mutationOptions' || prop === 'infiniteOptions') return (options: object = {}) => ({ ...options, queryKey: [path.join('.')] });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: { invalidateQueries: () => Promise.resolve() },
    apiFetch: () => undefined,
    getCurrentOrg: () => null,
    errorMessage: String,
    isStepUpRequired: () => false,
  };
});
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, error: null, isLoading: false }),
  useInfiniteQuery: () => ({ data: undefined, hasNextPage: false, fetchNextPage: () => undefined, isFetchingNextPage: false }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null, variables: undefined, reset: () => undefined }),
}));

const { fromDraft, applySuggestion } = await import('../src/routes/sales-invoices.tsx');
const { decimalToSend } = await import('../src/lib/decimal-input.ts');

const draft = {
  id: '0192f0aa-1111-7222-8333-944445555777',
  date: '2026-12-01',
  saleDate: null,
  lateReason: null,
  seriesId: null,
  correction: null,
  buyer: { kind: 'business', partyId: null, taxCode: null, name: 'Công ty A', address: null, email: null, identity: null },
  lines: [{ description: 'Hàng', unit: null, quantity: '1.5', unitPrice: '12500.5', vatRate: '10%' }],
} as never;

const proposal = {
  buyer: null,
  lines: [{ description: 'Dịch vụ', unit: null, quantity: '2.25', unitPrice: '1500000', vatRate: '8%', vatFrom: 'ai' }],
} as never;

describe('values entering the invoice form from data', () => {
  it('a reopened draft shows 1,5 and 12.500,5 in Vietnamese and sends 1.5 and 12500.5', () => {
    const line = fromDraft(draft, 'vi').lines[0];
    expect(line).toMatchObject({ quantity: '1,5', unitPrice: '12.500,5' });
    expect(decimalToSend(line?.quantity ?? '', 'vi')).toBe('1.5');
    expect(decimalToSend(line?.unitPrice ?? '', 'vi')).toBe('12500.5');
  });

  it('a reopened draft in English shows the English marks and sends the same numbers', () => {
    const line = fromDraft(draft, 'en').lines[0];
    expect(line).toMatchObject({ quantity: '1.5', unitPrice: '12,500.5' });
    expect(decimalToSend(line?.quantity ?? '', 'en')).toBe('1.5');
    expect(decimalToSend(line?.unitPrice ?? '', 'en')).toBe('12500.5');
  });

  it('the lines of a coworker\'s proposal come in the same way', () => {
    const state = fromDraft(draft, 'vi');
    const line = applySuggestion({ ...state, lines: [] }, proposal, 'vi').lines[0];
    expect(line).toMatchObject({ quantity: '2,25', unitPrice: '1.500.000', ai: 'ai' });
    expect(decimalToSend(line?.quantity ?? '', 'vi')).toBe('2.25');
    expect(decimalToSend(line?.unitPrice ?? '', 'vi')).toBe('1500000');
    expect(applySuggestion({ ...state, lines: [] }, proposal, 'en').lines[0]).toMatchObject({ quantity: '2.25', unitPrice: '1,500,000' });
  });

  it('a whole quantity stays as it was and a blank price stays blank', () => {
    const state = fromDraft({ ...(draft as object), lines: [{ description: 'Hàng', unit: null, quantity: '10', unitPrice: '', vatRate: '10%' }] } as never, 'vi');
    expect(state.lines[0]).toMatchObject({ quantity: '10', unitPrice: '' });
  });
});
