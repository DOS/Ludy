// SPDX-License-Identifier: AGPL-3.0-only
// The shapes of code-written counts keep a sentence only for a line the brief builder wrote (#11852): the honest side (a line of the builder's own kind keeps the sentence), the builder's kinds, and the pin that only the brief
// and the digest pass the kind of each cited fact. The sentences that must be dropped are in test/invariant/member-vy-figure-shape-kinds-core.test.ts.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired, builtByBriefLines } from '../src/member-vy/brief-figure-pairing.ts';

const SRC = new URL('../src/', import.meta.url).pathname;
// The lines as `briefLines` writes them (kernel-contract/src/meeting-brief.ts), with the kind it gives each.
const SIGN = 'eSign contract for Công ty A: Hợp đồng dịch vụ (sent; signed: 1 of 3; expires: 2026-12-31)';
const RECEIVABLE = 'Customer receivable for Công ty A: 1.000.000 VND; 3 open invoices; 1 overdue; overdue: 400.000 VND; oldest overdue due: 2026-10-30';
const PAYABLE = 'Supplier payable for Công ty B: 5.000.000 VND; 4 unpaid bills; since 2026-10-02';
const OBLIGATION = 'Confirmed obligation for Công ty A: Hợp đồng dịch vụ (value: 100 VND; 2 pending obligations (1 overdue))';
const COMPLETED = 'eSign contract for Công ty A: Hợp đồng dịch vụ (completed; signed: 2 of 2; completed: 2026-12-01)';

describe('the shapes keep the honest sentences over the lines of the builder, with their kinds', () => {
  it('keeps each shape when the cited line has the kind the builder gives it', () => {
    const rows: ReadonlyArray<readonly [string, readonly string[], readonly string[]]> = [
      ['Còn 2 người chưa ký.', [SIGN], ['sign_contract']],
      ['Hợp đồng có tổng 3 người ký (2 chưa ký).', [SIGN], ['sign_contract']],
      ['Hợp đồng có 1 người đã kí.', [SIGN], ['sign_contract']],
      ['Tổng 3 hóa đơn mở.', [RECEIVABLE], ['customer_receivable']],
      ['Khách có tổng 3 hóa đơn mở.', [RECEIVABLE], ['customer_receivable']],
      ['Tổng 4 hóa đơn chưa trả.', [PAYABLE], ['supplier_payable']],
      ['Nhà cung cấp có tổng 4 hóa đơn chưa trả.', [PAYABLE], ['supplier_payable']],
      ['Còn 1 nghĩa vụ quá hạn.', [OBLIGATION], ['sign_obligation']],
      ['Còn 1 quá hạn, là nghĩa vụ.', [OBLIGATION], ['sign_obligation']],
      ['Công ty A còn 3 hóa đơn mở, hợp đồng đã ký xong.', [RECEIVABLE, COMPLETED], ['customer_receivable', 'sign_contract']],
      ['Công ty A có 1 hóa đơn quá hạn và hợp đồng đã ký xong.', [RECEIVABLE, COMPLETED], ['customer_receivable', 'sign_contract']],
    ];
    for (const [sentence, facts, kinds] of rows) {
      for (const form of [sentence, sentence.normalize('NFD')]) expect(briefFiguresPaired(form, facts, undefined, kinds), `${form} | ${kinds.join(',')}`).toBe(true);
    }
  });

  it('keeps the same sentences next to a line of another kind that is not labelled, as the brief cites a decision or an item as well', () => {
    expect(briefFiguresPaired('Còn 2 người chưa ký.', ['Decision of the last meeting: giữ hợp đồng', SIGN], undefined, ['decision', 'sign_contract'])).toBe(true);
    expect(briefFiguresPaired('Tổng 3 hóa đơn mở.', [RECEIVABLE, 'Open item: Gửi báo giá (not given to anyone yet)'], undefined, ['customer_receivable', 'item'])).toBe(true);
  });

  it('drops them without the kinds, as the other features call it', () => {
    expect(briefFiguresPaired('Còn 2 người chưa ký.', [SIGN])).toBe(false);
    expect(briefFiguresPaired('Tổng 3 hóa đơn mở.', [RECEIVABLE])).toBe(false);
    expect(briefFiguresPaired('Tổng 4 hóa đơn chưa trả.', [PAYABLE])).toBe(false);
    expect(briefFiguresPaired('Còn 1 nghĩa vụ quá hạn.', [OBLIGATION])).toBe(false);
  });
});

describe('builtByBriefLines: the kind the builder gives the line that opens with the words', () => {
  it('is true for the four labelled kinds on their own words and nothing else', () => {
    expect(builtByBriefLines(RECEIVABLE, 'customer_receivable')).toBe(true);
    expect(builtByBriefLines(PAYABLE, 'supplier_payable')).toBe(true);
    expect(builtByBriefLines(SIGN, 'sign_contract')).toBe(true);
    expect(builtByBriefLines(OBLIGATION, 'sign_obligation')).toBe(true);
    for (const [text, wrong] of [[RECEIVABLE, 'supplier_payable'], [PAYABLE, 'customer_receivable'], [SIGN, 'sign_obligation'], [OBLIGATION, 'sign_contract'], [SIGN, 'decision'], [SIGN, 'weird'], [SIGN, ''], [RECEIVABLE, 'customer_invoice'], [PAYABLE, 'supplier_bill']] as const) {
      expect(builtByBriefLines(text, wrong), `${text.slice(0, 20)} | ${wrong}`).toBe(false);
    }
    expect(builtByBriefLines(SIGN, undefined)).toBe(false);
    expect(builtByBriefLines('Decision of the last meeting: giữ hợp đồng', 'decision')).toBe(false);
    expect(builtByBriefLines('Open item: eSign contract for A', 'item')).toBe(false);
  });
});

// Every call of `briefFiguresPaired` outside its own module, read from the source: the arguments of each call.
const sourceFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? sourceFiles(join(dir, name)) : name.endsWith('.ts') ? [join(dir, name)] : []));
const callsOf = (file: string): string[] => {
  const text = readFileSync(file, 'utf8');
  const calls: string[] = [];
  for (let at = text.indexOf('briefFiguresPaired('); at !== -1; at = text.indexOf('briefFiguresPaired(', at + 1)) {
    let depth = 0;
    let end = at + 'briefFiguresPaired'.length;
    for (; end < text.length; end += 1) {
      if (text[end] === '(') depth += 1;
      if (text[end] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    calls.push(text.slice(at + 'briefFiguresPaired('.length, end));
  }
  return calls;
};
// The number of arguments of a call: the commas at depth 0 (a trailing comma counted out), brackets and parentheses and template or string literals skipped.
const argumentCount = (rawCall: string): number => {
  // A comment inside the call may hold an apostrophe: the line comments are taken out first (no argument of these calls holds a "//" in a string).
  const call = rawCall.replace(/\/\/[^\n]*/gu, '');
  let depth = 0;
  let count = 1;
  let quote: string | null = null;
  for (let i = 0; i < call.length; i += 1) {
    const ch = call[i] as string;
    if (quote !== null) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (ch === ',' && depth === 0) count += 1;
  }
  return call.trimEnd().endsWith(',') ? count - 1 : count;
};

// The code of a file without its comments (a name in a comment is no use of it).
const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '');
// The names a file imports from the module of the figure checks.
const importedNames = (text: string): string[] => {
  const found = /import\s*\{([^}]*)\}\s*from\s*'[^']*brief-figure-pairing(?:\.ts)?'/u.exec(text);
  return found === null ? [] : (found[1] as string).split(',').map((name) => name.trim()).filter((name) => name !== '');
};
const FEATURES = ['member-vy/meeting-customer-voice.ts', 'member-vy/meeting-open-focus.ts', 'member-vy/meeting-project-status.ts'];

describe('only the brief and the digest pass the kind of each cited fact (#11852)', () => {
  const callers = sourceFiles(SRC)
    .filter((file) => !file.endsWith('brief-figure-pairing.ts'))
    .filter((file) => callsOf(file).length > 0)
    .map((file) => file.slice(SRC.length))
    .sort();

  it('is called from exactly the brief and the three features that read lines a person wrote', () => {
    expect(callers).toEqual(['member-vy/meeting-customer-voice.ts', 'member-vy/meeting-open-focus.ts', 'member-vy/meeting-project-status.ts', 'member-vy/meetings-brief.ts']);
  });

  it('is imported by name only, from exactly the four callers, so no alias or namespace import can hide a call from the pin', () => {
    const importers = sourceFiles(SRC)
      .filter((file) => !file.endsWith('brief-figure-pairing.ts') && /from '[^']*brief-figure-pairing(?:\.ts)?'/u.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(SRC.length))
      .sort();
    expect(importers).toEqual(callers);
    for (const file of importers) {
      const text = readFileSync(join(SRC, file), 'utf8');
      expect(text, file).not.toMatch(/import\s*\*\s*as\s+\w+\s+from\s+'[^']*brief-figure-pairing/u);
      expect(text, file).not.toMatch(/briefFiguresPaired\s+as\s+/u);
      expect(text, file).not.toMatch(/import\(\s*'[^']*brief-figure-pairing/u);
    }
  });

  it('is called with the sentence and the cited facts alone by the three features (no typed pieces, no kinds)', () => {
    for (const file of ['member-vy/meeting-customer-voice.ts', 'member-vy/meeting-open-focus.ts', 'member-vy/meeting-project-status.ts']) {
      const calls = callsOf(join(SRC, file));
      expect(calls.length, file).toBe(1);
      expect(argumentCount(calls[0] as string), `${file}: ${calls[0]}`).toBe(2);
    }
  });

  it('is called with the kind of each cited fact by the brief, which is the one place the kinds are the builder\'s', () => {
    const calls = callsOf(join(SRC, 'member-vy/meetings-brief.ts'));
    expect(calls.length).toBe(1);
    expect(argumentCount(calls[0] as string)).toBe(4);
    expect(calls[0]).toMatch(/\.kind\b/u);
  });

  it('imports exactly briefFiguresPaired in each feature, and uses the name once besides the import (no alias, spread, call, apply, bind or copy)', () => {
    for (const file of FEATURES) {
      const raw = readFileSync(join(SRC, file), 'utf8');
      const code = withoutComments(raw);
      expect(importedNames(raw), file).toEqual(['briefFiguresPaired']);
      expect(code.match(/briefFiguresPaired/gu)?.length, `${file}: the import and the one call`).toBe(2);
      expect(code, file).not.toMatch(/briefFiguresPaired\s*\.\s*(?:call|apply|bind)\b/u);
      expect(code, file).not.toMatch(/\bas\s+briefFiguresPaired\b|briefFiguresPaired\s+as\b/u);
      for (const call of callsOf(join(SRC, file))) expect(call, `${file}: a spread hides arguments`).not.toContain('...');
    }
  });

  it('is imported by the brief with briefFiguresPaired, receivableNotOverdueOf and signingCountsOf only, and no shape function or builtByBriefLines is imported outside the module and the brief', () => {
    expect(importedNames(readFileSync(join(SRC, 'member-vy/meetings-brief.ts'), 'utf8')).sort()).toEqual(['briefFiguresPaired', 'receivableNotOverdueOf', 'signingCountsOf']);
    const code = withoutComments(readFileSync(join(SRC, 'member-vy/meetings-brief.ts'), 'utf8'));
    expect(code.match(/briefFiguresPaired/gu)?.length).toBe(2);
    expect(code).not.toMatch(/briefFiguresPaired\s*\.\s*(?:call|apply|bind)\b/u);
    for (const file of sourceFiles(SRC)) {
      if (file.endsWith('brief-figure-pairing.ts') || file.endsWith('meetings-brief.ts')) continue;
      const text = withoutComments(readFileSync(file, 'utf8'));
      for (const name of ['honestShape', 'honestFactTotal', 'honestContractClause', 'honestSigningCounts', 'honestNotOverdue', 'receivableNotOverdueOf', 'signingCountsOf', 'builtByBriefLines']) {
        expect(text, `${file.slice(SRC.length)} uses ${name}`).not.toMatch(new RegExp(`\\b${name}\\b`, 'u'));
      }
    }
  });

  it('exports from the module of the figure checks exactly the known names, so a new wrapper of briefFiguresPaired is a visible change to this pin', () => {
    const names = [...readFileSync(join(SRC, 'member-vy/brief-figure-pairing.ts'), 'utf8').matchAll(/^export\s+(?:async\s+)?(?:function|const|interface|type|class)\s+(\w+)/gmu)].map((found) => found[1]).sort();
    expect(names).toEqual(['Day', 'briefFiguresPaired', 'builtByBriefLines', 'daysIn', 'honestContractClause', 'honestFactTotal', 'honestNotOverdue', 'honestShape', 'honestSigningCounts', 'receivableNotOverdueOf', 'sameDay', 'signingCountsOf', 'withoutDays']);
  });

  it('counts the arguments of the calls it reads', () => {
    expect(argumentCount('a, b')).toBe(2);
    expect(argumentCount("a, [b, c], f(d, e), 'x, y'")).toBe(4);
    expect(argumentCount('a,\n  b,\n')).toBe(2);
    expect(argumentCount('sentence.text, cited')).toBe(2);
    expect(argumentCount("a, // the builder's own\n  b")).toBe(2);
  });
});
