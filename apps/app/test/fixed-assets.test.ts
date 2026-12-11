// The register form (#919): its defaults per kind, its checks and the input it sends, and the months offered for a
// depreciation.
import { describe, expect, it } from 'vitest';
import {
  canEnterFromLine,
  countUnregisteredByKind,
  defaultAccounts,
  defaultKindForTab,
  filterFixedAssetsByTab,
  findDuplicateAsset,
  FIXED_ASSET_FORM_FIELDS,
  fixedAssetFieldProblem,
  fixedAssetFormProblem,
  fixedAssetInput,
  formFromUnregistered,
  monthLabel,
  previousMonth,
  recentMonths,
  summarizeFixedAssets,
  type FixedAssetForm,
} from '../src/lib/fixed-assets.ts';

const form = (over: Partial<FixedAssetForm> = {}): FixedAssetForm => ({
  kind: 'fixed_asset',
  name: 'Máy in',
  cost: '36.000.000',
  ...defaultAccounts('fixed_asset'),
  startMonth: '2026-10',
  months: '36',
  ...over,
});

describe('the new entry from a purchase line (#6654)', () => {
  it('is offered for an ordinary line and for a line of a replacement that is still to enter, and not for the line of an adjustment invoice', () => {
    expect(canEnterFromLine({ adjustment: false })).toBe(true);
    expect(canEnterFromLine({ adjustment: true })).toBe(false);
  });
});

describe('the form for a purchase line the register does not know (#6641)', () => {
  const line = { documentId: '0190a000-0000-7000-8000-0000000000d1', lineNo: 2, description: '  Laptop Dell Latitude  ', invoiceDate: '2026-10-05', account: '2111', amount: '45000000', kind: 'fixed_asset' as const, adjustment: false };

  it('is filled from the line, leaves the months to the person and sends the line as the source', () => {
    const filled = formFromUnregistered(line);
    expect(filled).toEqual({ kind: 'fixed_asset', name: 'Laptop Dell Latitude', cost: '45000000', assetAccount: '2111', accumulatedAccount: '2141', expenseAccount: '6422', startMonth: '2026-10', months: '', source: { documentId: line.documentId, lineNo: 2 } });
    // The months are the person's: the form cannot be sent without them.
    expect(fixedAssetFormProblem(filled)).toBe('months');
    expect(fixedAssetInput({ ...filled, months: '36' })).toEqual({
      kind: 'fixed_asset',
      name: 'Laptop Dell Latitude',
      cost: '45000000',
      assetAccount: '2111',
      accumulatedAccount: '2141',
      expenseAccount: '6422',
      startMonth: '2026-10',
      months: 36,
      source: { documentId: line.documentId, lineNo: 2 },
    });
  });

  it('is a prepaid cost with no accumulated account for a line on 242, and keeps the line\'s own sub-account', () => {
    const prepaid = formFromUnregistered({ ...line, account: '242', kind: 'prepaid_cost', description: 'Phần mềm 1 năm', amount: '12000000' });
    expect(prepaid).toMatchObject({ kind: 'prepaid_cost', assetAccount: '242', accumulatedAccount: '', expenseAccount: '6422', cost: '12000000' });
    expect(fixedAssetFormProblem({ ...prepaid, months: '12' })).toBeNull();
    expect(fixedAssetInput({ ...prepaid, months: '12' }).accumulatedAccount).toBeNull();
    expect(formFromUnregistered({ ...line, account: '2131' })).toMatchObject({ assetAccount: '2131', accumulatedAccount: '2143' });
    expect(formFromUnregistered(line).accumulatedAccount).toBe('2141');
    expect(fixedAssetInput(form())).not.toHaveProperty('source');
  });
});

describe('the fixed asset form', () => {
  it('sends a valid entry as the kernel takes it', () => {
    expect(fixedAssetFormProblem(form())).toBeNull();
    expect(fixedAssetInput(form())).toEqual({ kind: 'fixed_asset', name: 'Máy in', cost: '36000000', assetAccount: '2111', accumulatedAccount: '2141', expenseAccount: '6422', startMonth: '2026-10', months: 36 });
    const prepaid = form({ kind: 'prepaid_cost', ...defaultAccounts('prepaid_cost'), months: '12' });
    expect(fixedAssetFormProblem(prepaid)).toBeNull();
    expect(fixedAssetInput(prepaid).accumulatedAccount).toBeNull();
  });

  it('refuses a missing name, an amount that is not whole dong, accounts of the wrong kind and a bad schedule', () => {
    expect(fixedAssetFormProblem(form({ name: ' ' }))).toBe('name');
    expect(fixedAssetFormProblem(form({ cost: '0' }))).toBe('cost');
    expect(fixedAssetFormProblem(form({ cost: '-1000' }))).toBe('cost');
    expect(fixedAssetFormProblem(form({ accumulatedAccount: '' }))).toBe('accounts');
    expect(fixedAssetFormProblem(form({ kind: 'prepaid_cost' }))).toBe('accounts');
    expect(fixedAssetFormProblem(form({ expenseAccount: '511' }))).toBe('accounts');
    expect(fixedAssetFormProblem(form({ expenseAccount: '1541' }))).toBeNull();
    expect(fixedAssetFormProblem(form({ startMonth: '2026-13' }))).toBe('startMonth');
    expect(fixedAssetFormProblem(form({ months: '0' }))).toBe('months');
    expect(fixedAssetFormProblem(form({ months: '601' }))).toBe('months');
    expect(fixedAssetFormProblem(form({ months: '1.5' }))).toBe('months');
  });

  it('marks each field on its own, so every error sits under its field (#2004)', () => {
    const bad = form({ name: '', cost: 'abc', expenseAccount: '511', months: '0' });
    expect(FIXED_ASSET_FORM_FIELDS.filter((field) => fixedAssetFieldProblem(bad, field))).toEqual(['name', 'cost', 'accounts', 'months']);
    expect(FIXED_ASSET_FORM_FIELDS.filter((field) => fixedAssetFieldProblem(form(), field))).toEqual([]);
    // The cost as AmountInput keeps it while focused: grouped with dots or commas, it is still whole dong.
    expect(fixedAssetFieldProblem(form({ cost: '36,000,000' }), 'cost')).toBe(false);
  });

  it('offers the months up to the one before today, newest first', () => {
    expect(previousMonth('2026-10-21')).toBe('2026-09');
    expect(previousMonth('2027-01-05')).toBe('2026-12');
    expect(recentMonths('2027-02', 3)).toEqual(['2027-02', '2027-01', '2026-12']);
    expect(monthLabel('2026-09')).toBe('09/2026');
  });
});

// The hint shown while an entry is typed (#3607): the same name and cost as one in the register.
describe('the duplicate asset hint', () => {
  const asset = (patch: Record<string, unknown> = {}) => ({ name: 'Máy in văn phòng', cost: '12000000.0000', ended: null as unknown, ...patch });

  it('finds the asset with the same name and cost, ignoring case, spaces and the spelling of the amount', () => {
    expect(findDuplicateAsset([asset()], 'máy in văn phòng ', '12.000.000')).not.toBeNull();
    expect(findDuplicateAsset([asset({ cost: '12000000' })], 'Máy in văn phòng', '12000000')).not.toBeNull();
  });

  it('finds nothing when the name or the cost differs, or the asset was stopped', () => {
    expect(findDuplicateAsset([asset()], 'Máy in màu', '12.000.000')).toBeNull();
    expect(findDuplicateAsset([asset()], 'Máy in văn phòng', '12.000.001')).toBeNull();
    expect(findDuplicateAsset([asset({ ended: { month: '2026-10', reason: 'Thanh lý' } })], 'Máy in văn phòng', '12.000.000')).toBeNull();
  });

  it('says nothing before there is a name and a cost', () => {
    expect(findDuplicateAsset([asset()], '', '12.000.000')).toBeNull();
    expect(findDuplicateAsset([asset()], 'Máy in văn phòng', '')).toBeNull();
    expect(findDuplicateAsset([asset()], 'Máy in văn phòng', '0')).toBeNull();
  });
});

// An asset carried in with the opening balances (#6763): both numbers or neither, within the cost and the months of use.
describe('the brought-forward fields of the form', () => {
  const carried = (over: Partial<FixedAssetForm> = {}) => form({ cost: '120.000.000', months: '60', startMonth: '2024-01', broughtAmount: '48.000.000', broughtMonths: '24', ...over });

  it('sends nothing for an entry with both fields empty, and the pair for one with both filled', () => {
    expect(fixedAssetFormProblem(form())).toBeNull();
    expect(fixedAssetInput(form())).not.toHaveProperty('broughtForward');
    expect(fixedAssetFormProblem(carried())).toBeNull();
    expect(fixedAssetInput(carried())).toMatchObject({ cost: '120000000', months: 60, broughtForward: { amount: '48000000', months: 24 } });
  });

  it('needs both, an amount above 0 not above the cost, and months from 1 to the months of use', () => {
    for (const over of [
      { broughtMonths: '' },
      { broughtAmount: '' },
      { broughtAmount: '0' },
      { broughtAmount: '120.000.001' },
      { broughtMonths: '0' },
      { broughtMonths: '61' },
      { broughtMonths: 'abc' },
    ]) {
      expect(fixedAssetFieldProblem(carried(over), 'broughtForward'), JSON.stringify(over)).toBe(true);
    }
    // The whole cost exactly when every month is used.
    expect(fixedAssetFieldProblem(carried({ broughtAmount: '120.000.000', broughtMonths: '60' }), 'broughtForward')).toBe(false);
    expect(fixedAssetFieldProblem(carried({ broughtAmount: '120.000.000', broughtMonths: '59' }), 'broughtForward')).toBe(true);
    expect(fixedAssetFieldProblem(carried({ broughtMonths: '60' }), 'broughtForward')).toBe(true);
  });

  it('is last among the form fields, and ignored for a prepaid cost, which sends nothing of it', () => {
    expect(FIXED_ASSET_FORM_FIELDS.at(-1)).toBe('broughtForward');
    const prepaid = carried({ kind: 'prepaid_cost', ...defaultAccounts('prepaid_cost') });
    expect(fixedAssetFieldProblem(prepaid, 'broughtForward')).toBe(false);
    expect(fixedAssetInput(prepaid)).not.toHaveProperty('broughtForward');
  });
});

describe('split tabs, KPI summary, and unregistered counters (#8105)', () => {
  const items = [
    {
      kind: 'fixed_asset' as const,
      cost: '36000000',
      posted: '6000000',
      remaining: '30000000',
      startMonth: '2026-01',
      months: 36,
      ended: null,
      broughtForward: null,
    },
    {
      kind: 'prepaid_cost' as const,
      cost: '12000000',
      posted: '4000000',
      remaining: '8000000',
      startMonth: '2026-06',
      months: 12,
      ended: null,
      broughtForward: null,
    },
    {
      kind: 'prepaid_cost' as const,
      cost: '6000000',
      posted: '3000000',
      remaining: '3000000',
      startMonth: '2026-01',
      months: 6,
      ended: { month: '2026-03', reason: 'Hỏng' },
      broughtForward: null,
    },
  ];

  it('filters rows by tab and picks the matching default kind', () => {
    expect(filterFixedAssetsByTab(items, 'all')).toHaveLength(3);
    expect(filterFixedAssetsByTab(items, 'prepaid')).toHaveLength(2);
    expect(filterFixedAssetsByTab(items, 'fixed_asset')).toHaveLength(1);
    expect(defaultKindForTab('all')).toBe('fixed_asset');
    expect(defaultKindForTab('fixed_asset')).toBe('fixed_asset');
    expect(defaultKindForTab('prepaid')).toBe('prepaid_cost');
  });

  it('computes decimal.js KPI totals and excludes ended assets from estimatedMonthlyCharge', () => {
    expect(summarizeFixedAssets(items, 'prepaid', '2026-10')).toEqual({
      count: 2,
      activeCount: 1,
      endedCount: 1,
      totalCost: '18000000',
      totalPosted: '7000000',
      totalRemaining: '11000000',
      estimatedMonthlyCharge: '1000000',
    });
    expect(summarizeFixedAssets(items, 'all', '2026-10').estimatedMonthlyCharge).toBe('2000000');
  });

  it('splits unregistered purchase lines by TK 242 vs TK 211/213', () => {
    expect(countUnregisteredByKind([{ account: '2111' }, { account: '2131' }, { account: '242' }, { account: '2421' }])).toEqual({
      total: 4,
      fixedAssetCount: 2,
      prepaidCount: 2,
    });
  });
});
