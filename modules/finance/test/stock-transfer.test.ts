// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for inter-warehouse stock rebalancing planner (#7041, Refs #2525, #2499; Build 14c).
import { describe, expect, it } from 'vitest';
import { planStockRebalancing } from '../src/domain/stock-transfer.ts';

describe('planStockRebalancing (#7041)', () => {
  it('returns empty when an entity has fewer than two warehouses', () => {
    const result = planStockRebalancing([
      {
        itemId: 'i1',
        itemCode: 'SP01',
        itemName: 'Ca phe',
        unit: 'goi',
        balances: [{ warehouseId: 'w1', warehouseCode: 'KHO-CHINH', warehouseName: 'Kho chinh', onHand: '20' }],
      },
    ]);
    expect(result).toEqual([]);
  });

  it('pairs a surplus warehouse with an empty warehouse using exact decimal arithmetic', () => {
    const result = planStockRebalancing([
      {
        itemId: 'i1',
        itemCode: 'SP01',
        itemName: 'Ca phe',
        unit: 'goi',
        balances: [
          { warehouseId: 'w1', warehouseCode: 'KHO-CHINH', warehouseName: 'Kho chinh', onHand: '20' },
          { warehouseId: 'w2', warehouseCode: 'KHO-CN1', warehouseName: 'Kho CN1', onHand: '0' },
        ],
      },
    ]);
    expect(result).toEqual([
      {
        itemId: 'i1',
        itemCode: 'SP01',
        itemName: 'Ca phe',
        unit: 'goi',
        fromWarehouseId: 'w1',
        fromWarehouseCode: 'KHO-CHINH',
        fromWarehouseName: 'Kho chinh',
        fromOnHand: '20',
        toWarehouseId: 'w2',
        toWarehouseCode: 'KHO-CN1',
        toWarehouseName: 'Kho CN1',
        toOnHand: '0',
        suggestedQuantity: '10',
      },
    ]);
  });

  it('returns empty when warehouses are already balanced', () => {
    const result = planStockRebalancing([
      {
        itemId: 'i1',
        itemCode: 'SP01',
        itemName: 'Ca phe',
        unit: 'goi',
        balances: [
          { warehouseId: 'w1', warehouseCode: 'KHO-A', warehouseName: 'Kho A', onHand: '10' },
          { warehouseId: 'w2', warehouseCode: 'KHO-B', warehouseName: 'Kho B', onHand: '9' },
        ],
      },
    ]);
    expect(result).toEqual([]);
  });

  it('prioritizes empty/negative destination warehouses and respects limit', () => {
    const result = planStockRebalancing(
      [
        {
          itemId: 'i1',
          itemCode: 'SP01',
          itemName: 'Item 1',
          unit: 'cai',
          balances: [
            { warehouseId: 'w1', warehouseCode: 'A', warehouseName: 'Kho A', onHand: '30' },
            { warehouseId: 'w2', warehouseCode: 'B', warehouseName: 'Kho B', onHand: '2' },
          ],
        },
        {
          itemId: 'i2',
          itemCode: 'SP02',
          itemName: 'Item 2',
          unit: 'cai',
          balances: [
            { warehouseId: 'w1', warehouseCode: 'A', warehouseName: 'Kho A', onHand: '12' },
            { warehouseId: 'w2', warehouseCode: 'B', warehouseName: 'Kho B', onHand: '0' },
          ],
        },
      ],
      1,
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.itemCode).toBe('SP02');
    expect(result[0]?.suggestedQuantity).toBe('6');
  });
});
