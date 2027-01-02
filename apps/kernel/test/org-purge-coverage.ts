// Every table of a crove_* schema with an org_id column is deleted by ludy_kernel.org_purge or kept on purpose (#1217).
// A migration that adds a table restates org_purge with the table added to its lists; two such migrations written from
// the same base each restate that base, and the one merged second drops the other's table without a conflict, so the
// org's rows there would survive the purge. org-purge.db.test.ts reads the catalog of its migrated database and fails
// on such a table; org-purge-coverage.test.ts checks the reading and the messages on planted catalogs.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

// The tables org_purge leaves in place, with why (docs/runbooks/org-offboarding.md, the deletion map's
// table). A table is here and in that table, or org_purge deletes it.
export const KEPT: Readonly<Record<string, string>> = {
  'ludy_kernel.tenant': 'kept with status closed: the kept records reference it',
  'ludy_kernel.legal_entity': 'the companies and branches the books are kept for (#1278)',
  'ludy_kernel.audit_event': 'proof of who did what to the books; append-only, kept with the ledger',
  'ludy_kernel.outbox_event': 'archived, then deleted by the daily retention job 30 days after each event (#997)',
  'ludy_kernel.outbox_archive': 'the list of archived outbox days (#997); no personal data',
  'ludy_kernel.org_usage': 'usage counts; no personal data',
  'ludy_kernel.org_storage_reservation': 'short-TTL upload byte reservations; no personal data, pruned automatically on expiry (#12738)',
  'ludy_kernel.external_call': 'the ledger of calls to social platforms; no personal data',
  'ludy_kernel.inbound_address': 'inbound addresses are permanent tombstones (#37)',
  'ludy_social.landing_page_slug_tombstone': 'once-published landing page slugs are permanent tombstones preventing cross-tenant URL reclaim (#12258)',
  'ludy_kernel.number_series': 'gapless voucher numbering (#1401), kept with the ledger',
  'ludy_kernel.number_allocation': 'gapless voucher numbering (#1401), append-only, kept with the ledger',
  'ludy_kernel.number_void': 'gapless voucher numbering (#1401), append-only, kept with the ledger',
  'ludy_kernel.number_series_policy': 'gapless voucher numbering (#1401), kept with the ledger',
  'ludy_kernel.coworker_agent_end': 'the gateway agent ids the worker still has to end after the purge (#7291); an id and retry state, no personal data; an entry leaves when the gateway confirms the agent is gone',
  'ludy_finance.journal_entry': 'ledger (Accounting Law 88/2015, Art. 41)',
  'ludy_finance.journal_line': 'ledger (Accounting Law 88/2015, Art. 41)',
  'ludy_finance.purchase_document': 'ledger (Accounting Law 88/2015, Art. 41)',
  'ludy_finance.purchase_line': 'ledger (Accounting Law 88/2015, Art. 41)',
  'ludy_finance.purchase_tax_rate': 'ledger (Accounting Law 88/2015, Art. 41)',
  'ludy_finance.purchase_document_void': 'the rest of the books',
  'ludy_finance.org_account': 'the sub-accounts the ledger lines name by code',
  'ludy_finance.misa_goods_code': 'how the kept books map onto the MISA catalog (#1398)',
  'ludy_finance.portal_invoice_list': "the tax portal's record of the period's purchases (#465)",
  'ludy_finance.portal_invoice_row': "the tax portal's record of the period's purchases (#465)",
  'ludy_finance.cash_voucher': 'the rest of the books',
  'ludy_finance.bank_line': 'the rest of the books',
  'ludy_finance.bank_line_voucher_link': 'the rest of the books (#8168): links between bank statement lines and already-posted bank vouchers, kept with the books',
  'ludy_finance.journal_voucher': 'the rest of the books',
  'ludy_finance.fixed_asset': 'the rest of the books',
  'ludy_finance.fixed_asset_end_proposal': 'the rest of the books (#6715): the disposal voucher proposal of a fixed asset\'s end, kept with the asset',
  'ludy_finance.depreciation_line': 'the rest of the books',
  'ludy_finance.input_vat_check': 'the rest of the books',
  'ludy_finance.opening_invoice': 'supporting detail of the opening entry, kept with the books (#6898)',
  'ludy_finance.entry_review_mark': 'the rest of the books (#5182): a person\'s mark on a ledger entry, kept with it',
  'ludy_finance.period_lock': 'the rest of the books',
  'ludy_finance.period_balance_delta': 'the rest of the books',
  'ludy_finance.vat_return_filed': 'the rest of the books (#1400)',
  'ludy_finance.fct_assessment': 'Foreign Contractor Tax (Circular 103/2014 & Form 01/NTNN) assessments kept with the books (Accounting Law 88/2015, Art. 41) (#8573)',
  'ludy_finance.tax_filing_receipt': 'archived electronic tax filing receipts (PDF/XML), append-only and kept with the books (Accounting Law 88/2015, Art. 41) (#7930)',
  'ludy_finance.tax_risk_explanation': 'append-only versioned tax risk explanations linked to audit findings, kept with the books (Accounting Law 88/2015, Art. 41) (#8645)',
  'ludy_finance.owner_tax_confirmation': 'append-only 1-page owner tax confirmation brief sign-offs with SHA-256 ledger fingerprint, kept with the books (Accounting Law 88/2015, Art. 41) (#8732)',
  'ludy_finance.partner_access_audit': 'append-only partner API access audit log recording external accounting partner calls, kept with the books (Accounting Law 88/2015, Art. 41) (#11699)',
  'ludy_finance.period_carry_forward': 'month-end open-item carry-forward snapshots tied to period lock, kept with the books (Accounting Law 88/2015, Art. 41) (#8732)',
  'ludy_finance.period_review_query': 'external accountant period review queries pinned to books periods/vouchers, kept with the books (Accounting Law 88/2015, Art. 41) (#12905)',
  'ludy_finance.period_review_signoff': 'per-entity external accountant period review sign-off records, kept with the books (Accounting Law 88/2015, Art. 41) (#12905)',
  'ludy_finance.channel_order': 'the marketplace orders the stock moves of shipments and returns name, kept with the stock book (#2515)',
  'ludy_finance.channel_order_line': 'the lines of those orders, which the stock moves reference, kept with the stock book (#2515)',
  'ludy_finance.channel_settlement': 'the income reports of the marketplaces a member confirmed, which the entry that posts them will name, kept with the books (#2516)',
  'ludy_finance.channel_settlement_line': 'what a platform paid for each order of a settlement, kept with the books (#2516)',
  'ludy_finance.stock_move': 'the stock book: goods in and out, kept with the ledger (Accounting Law 88/2015, Art. 41) (#2512)',
  'ludy_finance.stock_costing_policy': 'the fiscal-year stock costing method per legal entity, locked once a month is closed: part of the books (#7039)',
  'ludy_finance.stock_count': 'the counts of the stock book (kiểm kê): the day, the norm and the voucher that posted the differences, part of the books (#2513)',
  'ludy_finance.stock_count_line': 'what each count found of each item, the figures the adjustment moves were made from (#2513)',
  'ludy_finance.stock_period': 'the months of the stock book that were closed, and the voucher that posted their cost: part of the books (#2513)',
  'ludy_finance.stock_period_item': 'what a closed month held of each item, the figures the cost of goods sold was posted from (#2513)',
  'ludy_finance.stock_period_layer': 'the remaining FIFO cost layers carried out of a closed stock month, append-only: part of the books (#7039)',
  'ludy_finance.stock_transfer': 'inter-warehouse stock transfer headers referenced by stock_move transfer lines: kept with the stock book (#7041)',
  'ludy_finance.stock_transfer_line': 'append-only inter-warehouse stock transfer lines referenced by stock_move: kept with the stock book (#7041)',
  'ludy_finance.stock_warehouse': 'the warehouses per legal entity referenced by stock_move and stock_count: kept with the stock book (#7040)',
  'ludy_finance.legal_entity_books': "each entity's accounting regime, which the kept entries were booked under (#1403)",
  'ludy_finance.household_profile': "a household business's tax group and PIT method, and the representative who signs its books: the books of Circular 152 are views over the kept ledger through this profile, so it stays with the accounting records (#2517)",
  'ludy_finance.micro_enterprise_profile': 'append-only Circular 58/2026 micro-enterprise accounting profiles (View-Over-TT133), kept with the books (Accounting Law 88/2015, Art. 41) (#8905)',
};

export type PurgeCatalog = {
  // Tables (schema.table) of the crove_* schemas with an org_id column, partitions left out.
  tables: readonly string[];
  // Foreign keys with ON DELETE CASCADE whose columns are all NOT NULL: every child row goes with its parent.
  cascades: ReadonlyArray<{ child: string; parent: string }>;
  // The body of ludy_kernel.org_purge(integer) (pg_proc.prosrc).
  purgeSource: string;
};

const TABLE = /(?:crove|ludy)_[a-z0-9_]+\.[a-z0-9_]+/;

// The tables org_purge deletes rows of. Whole: the lists its FOREACH loop deletes, and a DELETE whose only condition is
// the org. Partial: a DELETE with any other condition (the rows pinned rows keep, `id <> ALL (v_keep_...)`). Throws when
// the loop or one of its lists cannot be read, rather than finding fewer tables.
export function purgedTables(source: string): { whole: Set<string>; partial: Set<string> } {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
  const whole = new Set<string>();
  const partial = new Set<string>();
  const statement = new RegExp(`DELETE FROM\\s+(${TABLE.source})(?:\\s+(?:AS\\s+)?(?!WHERE\\b)\\w+)?\\s+WHERE\\s+([\\s\\S]*?)(?:;|\\bRETURNING\\b)`, 'gi');
  for (const m of code.matchAll(statement)) {
    const onlyOrg = /^(?:\w+\.)?org_id\s*=\s*\w+$/.test((m[2] as string).trim());
    (onlyOrg ? whole : partial).add(m[1] as string);
  }
  const loop = /FOREACH\s+\w+\s+IN\s+ARRAY\s+([\w\s|]+?)\s+LOOP/.exec(code);
  if (!loop) throw new Error('org_purge: no FOREACH ... IN ARRAY ... LOOP over its table lists; update purgedTables');
  for (const name of (loop[1] as string).split('||').map((s) => s.trim())) {
    const list = new RegExp(`\\b${name}\\s+text\\[\\]\\s*:=\\s*ARRAY\\[([\\s\\S]*?)\\];`).exec(code);
    if (!list) throw new Error(`org_purge: the list ${name} is not a text[] := ARRAY[...] it declares; update purgedTables`);
    for (const m of (list[1] as string).matchAll(new RegExp(`'(${TABLE.source})'`, 'g'))) whole.add(m[1] as string);
  }
  for (const table of whole) partial.delete(table);
  return { whole, partial };
}

export type Migrations = { createdIn: (table: string) => string | undefined; newestPurge: string };

export function purgeCoverageProblems(catalog: PurgeCatalog, kept: Readonly<Record<string, string>>, migrations: Migrations): string[] {
  const { whole, partial } = purgedTables(catalog.purgeSource);
  // Children that go with a parent deleted whole, transitively. Not with a parent deleted in part: the children of its
  // kept rows stay, so a child the purge stopped naming would pass unnoticed.
  for (let grown = true; grown; ) {
    grown = false;
    for (const { child, parent } of catalog.cascades) {
      if (whole.has(parent) && !whole.has(child)) {
        whole.add(child);
        grown = true;
      }
    }
  }
  const purged = new Set([...whole, ...partial]);
  const tables = new Set(catalog.tables);
  const problems: string[] = [];
  for (const table of [...tables].sort()) {
    if (purged.has(table) || table in kept) continue;
    const created = migrations.createdIn(table);
    problems.push(
      `${table}${created ? ` (created in supabase/migrations/${created})` : ''} has org_id, but ludy_kernel.org_purge does not delete it: ` +
        `add it to org_purge in a new migration that restates the newest definition (supabase/migrations/${migrations.newestPurge}), ` +
        'or, if the org\'s rows must stay, add it to KEPT in apps/kernel/test/org-purge-coverage.ts with the reason and to docs/runbooks/org-offboarding.md',
    );
  }
  for (const table of Object.keys(kept).sort()) {
    if (!tables.has(table)) problems.push(`${table} is on KEPT but is no crove_* table with org_id: remove it from KEPT`);
    else if (purged.has(table)) problems.push(`${table} is on KEPT but ludy_kernel.org_purge deletes it: remove it from KEPT`);
  }
  return problems;
}

export async function readPurgeCatalog(client: pg.Client): Promise<PurgeCatalog> {
  const tables = await client.query<{ name: string }>(`
    SELECT n.nspname || '.' || c.relname AS name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE (n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%') AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)`);
  const cascades = await client.query<{ child: string; parent: string }>(`
    SELECT cn.nspname || '.' || cc.relname AS child, pn.nspname || '.' || pc.relname AS parent
    FROM pg_catalog.pg_constraint k
    JOIN pg_catalog.pg_class cc ON cc.oid = k.conrelid
    JOIN pg_catalog.pg_namespace cn ON cn.oid = cc.relnamespace
    JOIN pg_catalog.pg_class pc ON pc.oid = k.confrelid
    JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
    WHERE k.contype = 'f' AND k.confdeltype = 'c'
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.unnest(k.conkey) col
        JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = col
        WHERE NOT a.attnotnull)`);
  const source = await client.query<{ src: string }>(`SELECT p.prosrc AS src FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_kernel.org_purge(integer)'::regprocedure`);
  return { tables: tables.rows.map((r) => r.name), cascades: cascades.rows, purgeSource: (source.rows[0] as { src: string }).src };
}

// Where each table was created and which migration restates org_purge last, from the migration files.
export function readMigrations(dir: string = MIGRATIONS_DIR): Migrations {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const text = new Map(files.map((f) => [f, readFileSync(`${dir}/${f}`, 'utf8')]));
  const newestPurge = files.filter((f) => /CREATE OR REPLACE FUNCTION (?:ludy|crove)_kernel\.org_purge\(/.test(text.get(f) as string)).at(-1);
  if (!newestPurge) throw new Error('no migration defines ludy_kernel.org_purge');
  return {
    newestPurge,
    createdIn: (table) => {
      const pattern = new RegExp(`CREATE (?:UNLOGGED )?TABLE(?: IF NOT EXISTS)?\\s+${table.replace('.', '\\.')}\\b`, 'i');
      return files.find((f) => pattern.test(text.get(f) as string));
    },
  };
}
