// SPDX-License-Identifier: AGPL-3.0-only
// Stage 34 S34-2 (#9515): Vietnamese diacritic folding and behavioral tests invoking teamDirectoryList.handler.
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import type { QueryContext } from '@ludy/kernel-runtime';
import {
  foldDirectorySearch,
  matchesDirectorySearch,
  teamDirectoryList,
} from '../src/team-directory.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const LE_ID = '00000000-0000-7000-8000-000000000002';
const DEPT_FIN_ID = '00000000-0000-7000-8000-000000000010';
const DEPT_ENG_ID = '00000000-0000-7000-8000-000000000011';
const USER_AN_ID = '00000000-0000-7000-8000-000000000101';
const USER_DUC_ID = '00000000-0000-7000-8000-000000000102';
const EMP_AN_ID = '00000000-0000-7000-8000-000000000201';
const EMP_DUC_ID = '00000000-0000-7000-8000-000000000202';

function createDirectoryTrx(): Transaction<Database> {
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      const sqlText = compiled.sql;
      if (sqlText.includes('has_team_visibility')) {
        return { rows: [{ allowed: true }] } as unknown as QueryResult<R>;
      }
      if (sqlText.includes('team_directory_list')) {
        return {
          rows: [
            {
              id: EMP_AN_ID,
              legal_entity_id: LE_ID,
              display_name: 'Nguyễn Văn An',
              job_title: 'Kế toán trưởng',
              department_id: DEPT_FIN_ID,
              department_name: 'Tài chính - Kế toán',
              user_id: USER_AN_ID,
              started_on: '2024-01-15',
            },
            {
              id: EMP_DUC_ID,
              legal_entity_id: LE_ID,
              display_name: 'Trần Thị Đức',
              job_title: 'Trưởng nhóm Kỹ thuật',
              department_id: DEPT_ENG_ID,
              department_name: 'Công nghệ',
              user_id: USER_DUC_ID,
              started_on: '2023-05-01',
            },
          ],
        } as unknown as QueryResult<R>;
      }
      if (sqlText.includes('team_org_chart_departments')) {
        return {
          rows: [
            {
              id: DEPT_FIN_ID,
              legal_entity_id: LE_ID,
              name: 'Tài chính - Kế toán',
              code: 'FIN',
              pay_function: 'admin',
              manager_user_id: USER_AN_ID,
              active_employees: 1,
            },
            {
              id: DEPT_ENG_ID,
              legal_entity_id: LE_ID,
              name: 'Công nghệ',
              code: 'ENG',
              pay_function: 'production',
              manager_user_id: USER_DUC_ID,
              active_employees: 1,
            },
          ],
        } as unknown as QueryResult<R>;
      }
      if (sqlText.includes('member_profiles')) {
        return {
          rows: [
            { user_id: USER_AN_ID, email: 'an.nguyen@example.test', display_name: 'Nguyễn Văn An' },
            { user_id: USER_DUC_ID, email: 'duc.tran@example.test', display_name: 'Trần Thị Đức' },
          ],
        } as unknown as QueryResult<R>;
      }
      return { rows: [] } as unknown as QueryResult<R>;
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => conn,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (inst) => new PostgresIntrospector(inst),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }) as unknown as Transaction<Database>;
}

function createDirectoryCtx(): QueryContext {
  return {
    trx: createDirectoryTrx(),
    orgId: ORG_ID,
    actor: { type: 'user', userId: USER_AN_ID, aal: 'aal1' },
    role: 'owner',
    query: async () => {
      throw new Error('unexpected ctx.query call');
    },
    reviserOf: () => null,
    agent: null,
    vy: null,
  } as unknown as QueryContext;
}

describe('HR Stage 34 teamDirectoryList Vietnamese diacritic folding (#9515)', () => {
  const members = [
    {
      displayName: 'Nguyễn Văn An',
      jobTitle: 'Kế toán trưởng',
      departmentName: 'Tài chính - Kế toán',
      workEmail: 'an.nguyen@example.test',
    },
    {
      displayName: 'Trần Thị Đức',
      jobTitle: 'Trưởng nhóm Kỹ thuật',
      departmentName: 'Công nghệ',
      workEmail: 'duc.tran@example.test',
    },
  ] as const;

  it('folds Vietnamese diacritics including đ and Đ into ASCII d', () => {
    expect(foldDirectorySearch('Nguyễn Văn An')).toBe('nguyen van an');
    expect(foldDirectorySearch('Đào Minh Đức')).toBe('dao minh duc');
    expect(foldDirectorySearch('Kỹ thuật ĐÀ NẴNG')).toBe('ky thuat da nang');
  });

  it('matches unaccented multi-word queries across name, title, department, and email', () => {
    expect(matchesDirectorySearch(members[0], 'nguyen an')).toBe(true);
    expect(matchesDirectorySearch(members[0], 'Nguyễn Văn An')).toBe(true);
    expect(matchesDirectorySearch(members[0], 'ke toan truong')).toBe(true);
    expect(matchesDirectorySearch(members[0], 'tai chinh')).toBe(true);
    expect(matchesDirectorySearch(members[0], 'an.nguyen@example.test')).toBe(true);

    expect(matchesDirectorySearch(members[1], 'duc')).toBe(true);
    expect(matchesDirectorySearch(members[1], 'tran duc')).toBe(true);
    expect(matchesDirectorySearch(members[1], 'ky thuat cong nghe')).toBe(true);

    expect(matchesDirectorySearch(members[0], 'duc')).toBe(false);
    expect(matchesDirectorySearch(members[0], 'nguyen binh')).toBe(false);
    expect(matchesDirectorySearch(members[0], '   ')).toBe(true);
    expect(matchesDirectorySearch(members[0], undefined)).toBe(true);
  });

  it('filters active directory members with diacritic folding in teamDirectoryList.handler without salary/PII fields', async () => {
    const ctx = createDirectoryCtx();

    const anRes = await teamDirectoryList.handler(ctx, { search: 'nguyen an' });
    expect(anRes.totalActive).toBe(2);
    expect(anRes.items.map((i) => i.id)).toEqual([EMP_AN_ID]);
    expect(anRes.items[0]).toEqual({
      id: EMP_AN_ID,
      legalEntityId: LE_ID,
      displayName: 'Nguyễn Văn An',
      jobTitle: 'Kế toán trưởng',
      departmentId: DEPT_FIN_ID,
      departmentName: 'Tài chính - Kế toán',
      workEmail: 'an.nguyen@example.test',
      startedOn: '2024-01-15',
      tenureBucket: expect.any(String),
      isManager: true,
    });

    const ducRes = await teamDirectoryList.handler(ctx, { search: 'duc' });
    expect(ducRes.items.map((i) => i.id)).toEqual([EMP_DUC_ID]);

    const roleRes = await teamDirectoryList.handler(ctx, { search: 'ke toan' });
    expect(roleRes.items.map((i) => i.id)).toEqual([EMP_AN_ID]);

    const noneRes = await teamDirectoryList.handler(ctx, { search: 'khong ton tai' });
    expect(noneRes).toEqual({ items: [], totalActive: 2 });
  });
});
