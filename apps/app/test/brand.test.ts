// The product name users see comes from one setting, BRAND_NAME (issue #1040): messages and guides say {brand}, and
// the i18n layer fills it in, so no screen hard-codes a name. With no name configured it is Ludy (#1683), and no screen
// says Crove, the old name; the AI coworkers are named by what they cover ({gm}, {finance}, {sales}, {marketing}, {system}).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTranslator, useTranslations } from 'use-intl';
import { COWORKERS, DEFAULT_BRAND, brandCatalog, brandFileName, brandName, setBrandName, withBrand } from '../src/i18n/brand.ts';
import { LOCALES } from '../src/i18n/locale.ts';
import { SOURCE_CATALOGS, catalog, translator, translatorFor } from '../src/i18n/runtime.ts';
import { crmGuide } from '../src/lib/crm-guide.ts';
import { quickGuide } from '../src/lib/quick-guide.ts';

// Messages that may name Crove itself whatever the brand: legal and source notices (the AGPL notice and the link to
// the source code name the project, not the product). Dotted keys; none today.
const ALLOWED_MESSAGES: ReadonlySet<string> = new Set<string>([]);

// Source lines outside the catalogs that may say "Crove". File paths relative to src/; none today.
const ALLOWED_SOURCE: Readonly<Record<string, RegExp>> = {};

const src = join(import.meta.dirname, '..', 'src');
const app = join(import.meta.dirname, '..');

// What the browser shows before main.tsx knows the configured name, or without it: the page title, the installed app's
// name and a push notification's fallback title. None of them may say Crove. The HTML comments are scanned with the
// rest: they are short, and stripping them with a pattern is the kind of HTML sanitizing CodeQL rightly distrusts.
const STATIC_FILES = ['index.html', 'public/assets/manifest.webmanifest', 'public/assets/sw.js'];

function messages(node: unknown, prefix = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[prefix, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) => messages(value, prefix ? `${prefix}.${key}` : key));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'messages' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !name.endsWith('.d.ts') ? [path] : [];
  });
}

// The code of a line without its comment: a line that is a comment, or the part after ` // `, a JSX comment or a
// one-line block comment. Good enough for this codebase, where comments are whole lines or trail the code.
function code(line: string): string {
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return '';
  return line.replace(/\{\/\*.*?\*\/\}/g, '').replace(/\/\*.*?\*\//g, '').replace(/(^|\s)\/\/\s.*$/, '');
}

describe('brand name (#1040)', () => {
  afterEach(() => setBrandName(undefined));

  it('no message hard-codes "Crove": every one says {brand}', () => {
    for (const locale of LOCALES) {
      const offenders = messages(SOURCE_CATALOGS[locale]).filter(([key, text]) => /\bCrove\b/.test(text) && !ALLOWED_MESSAGES.has(key));
      expect(offenders, locale).toEqual([]);
    }
  });

  it('no screen, guide or helper text in the app source hard-codes "Crove"', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(src)) {
      const name = relative(src, file).replaceAll('\\', '/');
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/\bCrove\b/.test(code(line)) && !ALLOWED_SOURCE[name]?.test(line.trim())) offenders.push(`${name}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(offenders).toEqual([]);
  });

  it('fills the configured name into every message and guide, and "Ludy" by default', () => {
    expect(DEFAULT_BRAND).toBe('Ludy');
    expect(brandName()).toBe(DEFAULT_BRAND);
    expect(translator()('common.serverUnreachable')).toContain('Ludy');
    setBrandName('Tên Mới');
    expect(brandName()).toBe('Tên Mới');
    // Translators made before the name was set are replaced.
    expect(translator()('common.serverUnreachable')).toContain('Tên Mới');
    for (const locale of LOCALES) {
      const text = messages(catalog(locale))
        .map(([, message]) => message)
        .join('\n');
      expect(text, locale).not.toMatch(/\bCrove\b|\{brand\}/);
      expect(text, locale).toContain('Tên Mới');
    }
    const guides = LOCALES.flatMap((locale) => [...quickGuide('Tên Mới', locale), ...crmGuide('Tên Mới', locale)]).flatMap((step) => [step.title, ...step.items]).join('\n');
    expect(guides).toContain('Tên Mới');
    expect(guides).not.toMatch(/\bCrove\b|\{brand\}/);
  });

  // #1045: downloaded files are named after the product too, so no message spells a file name with "ludy-" or "crove-".
  it('names downloaded files after the brand', () => {
    for (const locale of LOCALES) {
      const offenders = messages(SOURCE_CATALOGS[locale]).filter(([, text]) => /\b(?:ludy|crove)-/.test(text));
      expect(offenders, locale).toEqual([]);
    }
    expect(catalog('vi').journal.exportFile).toBe('ludy-but-toan-{org}.xlsx');
    setBrandName('Tên Mới');
    expect(catalog('vi').journal.exportFile).toBe('ten-moi-but-toan-{org}.xlsx');
    expect(brandFileName('ludy-ke-hoach-2026-10.csv')).toBe('ten-moi-ke-hoach-2026-10.csv');
    expect(brandFileName('crove-ke-hoach-2026-10.csv')).toBe('ten-moi-ke-hoach-2026-10.csv');
    expect(brandFileName('chung-tu.pdf')).toBe('chung-tu.pdf');
    expect(withBrand('Tệp {brandSlug}-but-toan.xlsx của {brand}')).toBe('Tệp ten-moi-but-toan.xlsx của Tên Mới');
  });

  // #1683: with no BRAND_NAME, every screen says Ludy; the old name shows nowhere, in any case (a #crove
  // hashtag example too).
  it('shows no "Crove" with no brand configured', () => {
    for (const locale of LOCALES) {
      const offenders = messages(catalog(locale)).filter(([key, text]) => /\bcrove\b/i.test(text) && !ALLOWED_MESSAGES.has(key));
      expect(offenders, locale).toEqual([]);
    }
    const guides = LOCALES.flatMap((locale) => [...quickGuide(undefined, locale), ...crmGuide(undefined, locale)]).flatMap((step) => [step.title, ...step.items]).join('\n');
    expect(guides).not.toMatch(/\bcrove\b/i);
    for (const file of STATIC_FILES) {
      const shown = readFileSync(join(app, file), 'utf8')
        .split('\n')
        .map(code)
        .join('\n');
      expect(shown, file).not.toMatch(/\bcrove\b/i);
      expect(shown, file).toContain(DEFAULT_BRAND);
    }
  });

  // #1683, #2410: the AI is a team of coworkers, never an assistant. Each app names the coworker of its role through a
  // placeholder, the same in both languages and whatever the brand; the names themselves are the roster's, one place.
  it('names the AI coworkers by role, one per app, in both languages', () => {
    expect(Object.keys(COWORKERS).sort()).toEqual(['analytics', 'finance', 'gm', 'marketing', 'sales', 'system']);
    const named = (locale: (typeof LOCALES)[number], role: string) =>
      messages(SOURCE_CATALOGS[locale])
        .filter(([, text]) => text.includes(`{${role}}`))
        .map(([path]) => path);
    // Where each coworker is named: the messages of the screens its app owns. The general manager names the work across apps
    // (the AI budget); the system coworker is reserved and hidden, with no message.
    const APP_OF: Record<string, RegExp> = {
      finance: /^(vyWorkspace\.routines\.|vyWorkspace\.lyDispatch\.|accountingAdvances\.|auth\.|aiMeter\.features\.(?:finance_close_autopilot_brief|finance_portal_three_way_brief|finance_cfo_flash_report|finance_variance_memo_draft|finance_vy_ly_dispatch|finance_tax_calendar_brief|finance_recurring_sales_brief|finance_document_request_assist|hr_offboarding_blocker_explain|hr_contract_conversion_audit|hr_self_payslip_variance_explain|hr_payroll_close_audit|hr_team_manager_coverage_advise|hr_journey_audit)$|commands\.hr\.offboarding\.ai_audit$|balanceConfirmation\.|bank\.(?:payroll|signDeposit)\.aiState\.|bank\.match\.candidatesNote|bank\.balanceCheck\.causes\.|bank\.feeSettlement\.lyBadge|vouchers\.form\.accountSuggestAi|household\.(?:qttExplain|qttExpenses)\.|household\.ytdDeductionLy|ledger\.|marketplaceBalance\.line|vendors\.payable\.lineAi\.|vendors\.disbursement\.advisor\.|misaCheck\.lineAi\.|misaAmisPreview\.notes\.|financeOverview\.|lyAutopilot\.|financeMonthEndHub\.|financeCashForecast\.|financeTaxCalendar\.|financeVarianceMemo\.|fixedAssets\.(?:capitalizationGuard|scheduleAdvisor|intl)\.|hrMy\.(?:coworker|hub|stage6b|stage39b|stage39c|leave|payslips|attendance|overtime|teamManagerConsole)\.|hrPayroll\.(?:coworker|stage8c|payslipEmail|closeHub|attendancePay|budgetPlanner|globalClose|guided)\.|hrEmployees\.(?:addendum|assets|certificates|contractConversionHub|documents|jobPayChange|journeyPanel|offboardingHub|recognitionDiscipline|stage39bExpenses|stage39cCommissions)\.|hrAttendance\.exceptionWorkbench\.ly\.|hrRecruiting\.pipelineBoard\.ly\.|hrTeam\.leaveCalendar\.|hrOkr\.|hrStage8d\.|inboxDetail\.|openingInvoiceDraft\.|paymentReminders\.|recurringSalesInvoices\.|salesInvoices\.ai\.|stock\.(suggest|low|costing|transfers|lots|health)\.|stock\.counts\.surplusAiLabel|tingeeCollection\.|vat\.lateSummary\.|vat\.workingNote\.|vat\.offset\.title|inbox\.(?!socialMails))/,
      sales: /^(vyWorkspace\.routines\.|bookings\.|booking\.|conversations\.|commands\.|contacts\.(company|profileSuggestions|enrichment|loyalty|referrals)\.|crmCustomFields\.|feedback\.(dyDraftButton|dyDraftTitle|dyApprovalHint)$|leadScoring\.|repMailbox\.|orderReturns\.|quotes\.(suggest|dealOffer|orders\.(settlement|shipping|paymentLink))\.|deals\.(nextSteps\.followup|dyBundle|repStyle|preMeetingBrief|analytics\.insights|retainers|lifecycleReminders\.draftStateAi)\.|deals\.lifecycleReminders\.draftStateAi$|inboxDetail\.(engageAboutValue\.retainer_origin_ai|engageRetainerRenewalNote|engageKinds\.crm_retainer_renewal)$|reports\.sales\.insights\.|today\.items\.crm\.|meetings\.briefFacts\.research|aiMeter\.features\.(conversations_task_title_suggest|conversation_comment_rule_suggest|crm_meeting_research|crm_contact_profile_extract|crm_enrichment_prioritize|crm_enrichment_signature|crm_pipeline_insights|crm_company_dossier|crm_dy_bundle|crm_custom_fields_fill_suggest|crm_shipping_recommendation|crm_order_payment_reminder|crm_booking_deposit_reminder|crm_loyalty_message_suggest|crm_referral_message_suggest|crm_customer_portal_suggest|crm_csat_recovery|crm_order_return_triage|crm_service_pack_renewal|crm_group_session_waitlist_offer|crm_gift_card_expiry_reminder|crm_affiliate_settlement_notice|crm_lifecycle_message_suggest|crm_restock_waitlist_notice_draft|crm_lead_score_followup|crm_rep_mailbox_extract)$)/,
      marketing: /^(vyWorkspace\.routines\.|social\.|ads\.|email\.|deals\.(promos|referrals)\.|deals\.lifecycleReminders\.campaignDraftStateAi$|conversations\.(?:zaloBroadcast|wake|routing|faq)\.|bookings\.groupSessions\.promo\.aiDraftBadge$|feedback\.(?:uyQuoteButton|uyQuoteTitle)$|commands\.crm\.(?:feedback\.social_quote_ai_source|gift_card\.promo_draft_source|affiliate\.promo_draft_source|lifecycle\.suggest_birthday_campaign_source)$|inbox\.socialMails\.|reports\.attribution\.|aiMeter\.features\.(?:ads_conversion_signal_health|crm_attribution_brief|crm_loyalty_campaign_suggest|crm_referral_campaign_suggest|social_workshop_promo_draft|crm_gift_card_promo_copy|crm_affiliate_promo_kit|crm_lifecycle_birthday_campaign_suggest)$|kernelErrors\.codes\.(AI_|ALT_TEXT_))/,
      gm: /^(agentProfile\.|vyWorkspace\.title|vyWorkspace\.routines\.|vyWorkspace\.lyDispatch\.|ludyMail\.|financeBudgets\.rollup\.analyzeWithVy$|integrationsHub\.|aiMeter\.|hrMy\.coworker\.|messenger\.vyPackager\.|myWork\.calendar\.weekVyPlannerButton$|projectRetainerOps\.brief\.|commands\.notes\.vy\.wiki_sop_audit_inputs$|commands\.projects\.(?:comms\.checkin\.blocker_summary_source|esign_handoff\.vy_draft_source|handover_pack\.(?:vy_client_summary_source|vy_retrospective_source)|import_assist\.source|messenger\.thread_actions_source|meta_field\.ai_schema_source|portal\.(?:cash_csat_vy_source|feedback\.(?:digest_source|reply_draft_source)|notification\.vy_draft_source)|project\.(?:client_delivery_brief_source|crm_kickoff_plan_source)|task\.bulk_triage_source|triage\.(?:thread_extract_source|resolution_draft_source))$|today\.brief\.|today\.weekly\.|commands\.meetings\.(?:open_focus|customer_voice)\.|commands\.meetings\.(?:share_check|project_status)\.|meetings\.catchUp\.|meetings\.followupReplies\.|meetings\.live\.copy\.|meetings\.liveAsk\.|meetings\.openActions\.|meetings\.(?:openFocus|customerVoice)\.|meetings\.(?:shareCheck|projectStatus)\.|notes\.(?:docBar\.vyButton$|inspector\.tabs\.vy$|projectKickoff\.|transcriptImport\.|voiceCapture\.|wikiAudit\.|wikiSopAdvisor\.)|projects\.(?:(?:bulkTriageVy|calendar|cashGap|changeOrderVy|clientDeliveryBrief|comms|crmKickoffVy|esignVy|expenseCostAudit|costControlAudit|boqVyAdvisor|warrantyVyAdvisor|proofVyAdvisor|siteLogVyAdvisor|subcontractsVyAdvisor|materialReceiptsVyAdvisor|punchHandoverVyAdvisor|equipmentVyAdvisor|drawingVyAdvisor|importVyAssist|voiceCapture|timeBillingAudit|handoverPackVy|metaFields\.vySchema|okrRisk|portal|profitability\.marginAudit|retainerAdvisor|sopAdvisor|triage\.ticketLoop\.(?:vyExtract|resolutionDraft)|weeklyStatus|workOrderAudit|workToolbar|cycles\.summary|workload)\.|board\.(?:emptyCanvasHint|emptyCanvasVyPropose)$|modals\.quickAddVy$)|sign\.(addendumComposer|changeRequests|dossier|duplicateTemplate|engagement|fieldResponses|invitePresets|monthlyRegister|policyTracker|postSealApprovalDrawer|prepareStudio|setupWizard|templateStudio|vnSmeStarterLibrary)\.|kernelErrors\.codes\.AI_BUDGET_EXHAUSTED)/,
    };
    for (const [role, where] of Object.entries(APP_OF)) {
      expect(named('vi', role).length, role).toBeGreaterThan(0);
      expect(named('en', role), role).toEqual(named('vi', role));
      for (const path of named('en', role)) expect(path, `${role}: ${path}`).toMatch(where);
    }
    expect(named('en', 'system'), 'reserved').toEqual([]);
    setBrandName('Tên Mới');
    for (const locale of LOCALES) {
      const filled = Object.fromEntries(messages(catalog(locale)));
      for (const [role, name] of Object.entries(COWORKERS)) {
        for (const path of named(locale, role)) expect(filled[path], `${locale} ${path}`).toMatch(new RegExp(`\\b${name}\\b`));
        expect(Object.values(filled).join('\n'), locale).not.toContain(`{${role}}`);
      }
    }
    // Whoever holds a role, the message says so through the roster: the names are not written in the catalogs.
    // The sign-in line speaks for the suite and names no coworker (#3593); the accounting line moved to the first Accounting screen.
    expect(catalog('en').auth.tagline).not.toContain(COWORKERS.finance);
    expect(catalog('vi').financeOverview.empty.hint).toContain(`đồng nghiệp AI ${COWORKERS.finance} đề xuất hạch toán, bạn duyệt`);
    expect(catalog('en').financeOverview.empty.hint).toContain(`${COWORKERS.finance}, your AI coworker, proposes the entries`);
    expect(catalog('en').bookings.suggest.ai.noWindows).toMatch(new RegExp(`^${COWORKERS.sales} `));
    expect(catalog('en').conversations.draft.ask).toBe(`Ask ${COWORKERS.sales} to draft a reply`);
    expect(withBrand('{finance} của {brand}')).toBe(`${COWORKERS.finance} của Tên Mới`);
  });

  // #2410: no "assistant" or "trợ lý" in the catalogs or in any source of the app, comments included (the "AI agent"
  // label, the badges, the kill switch and the AI budgets keep the word AI, never assistant).
  it('never calls the AI an assistant', () => {
    for (const locale of LOCALES) {
      const found = messages(SOURCE_CATALOGS[locale])
        .filter(([, text]) => /assistant|trợ lý/i.test(text.normalize('NFC')))
        .map(([key]) => key);
      expect(found, locale).toEqual([]);
    }
    const files = [src, join(src, 'i18n', 'messages')].flatMap((dir) => readdirSync(dir).filter((n) => /\.tsx?$/.test(n)).map((n) => join(dir, n)));
    const all = [...sourceFiles(src), ...files];
    const hits = all.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((text, i) => (/assistant|trợ lý/i.test(text.normalize('NFC')) ? [`${relative(src, file)}:${i + 1}`] : [])),
    );
    expect(hits).toEqual([]);
  });

  // #13510, #1210 (DESIGN.md 1.1): Vy is the sole conversational interface; operational coworkers
  // (Ly, Uy, Dy, My, Ty) never appear on "Hỏi <name>" / "Ask <name>" action buttons. Checks literal
  // coworker names in SOURCE_CATALOGS (not resolved {role} placeholders or TSX source). Only
  // existing prose/status messages are allowlisted until rewritten.
  it('contains no "Hỏi/Ask <coworker>" action button labels in vi or en (#13510)', () => {
    const ALLOWED_PROSE_COWORKER_ASK = new Set<string>([
      'hrMy.payslips.disputeHint',
      'hrPayroll.diff.aiStates.busy',
      'hrPayroll.stage7e.publishHint',
    ]);
    const ASK_COWORKER_RE = /(?<![\p{L}\p{N}_])(?:[Hh]ỏi|HỎI|[Aa]sk|ASK)\s+(?:Ly|Uy|Dy|My|Ty|LY|UY|DY|MY|TY)(?![\p{L}\p{N}_])/u;
    for (const locale of LOCALES) {
      const offenders = messages(SOURCE_CATALOGS[locale])
        .filter(([key, text]) => !ALLOWED_PROSE_COWORKER_ASK.has(key) && ASK_COWORKER_RE.test(text.normalize('NFC')))
        .map(([key, text]) => `${key}: ${text}`);
      expect(offenders, locale).toEqual([]);
    }
  });

  // #1683: the products are named after the brand, so a deployment's own name carries over.
  it('names the apps after the brand', () => {
    expect(catalog('vi').nav.appNames).toMatchObject({ finance: 'Ludy Tài chính', crm: 'Ludy CRM', marketing: 'Ludy Marketing', sign: 'Ludy eSign' });
    expect(catalog('en').nav.appNames).toMatchObject({ finance: 'Ludy Finance', crm: 'Ludy CRM', marketing: 'Ludy Marketing', sign: 'Ludy eSign' });
    setBrandName('Tên Mới');
    expect(catalog('vi').nav.appNames.crm).toBe('Tên Mới CRM');
    expect(catalog('vi').nav.appNames.marketing).toBe('Tên Mới Marketing');
    expect(catalog('vi').nav.appNames.sign).toBe('Tên Mới eSign');
  });

  it('keeps an apostrophe literal inside ICU messages', () => {
    const messages = brandCatalog({ a: '{brand} đọc {count, plural, other {# tệp}}', b: "{brand}'s {x}" }, "Joe's");
    const t = createTranslator({ locale: 'vi', messages });
    expect(t('a', { count: 2 })).toBe("Joe's đọc 2 tệp");
    expect(t('b', { x: '{y}' })).toBe("Joe's's {y}");
    expect(withBrand('Trong {brand}: {brand}', "Joe's")).toBe("Trong Joe's: Joe's");
  });

  it('ignores a name that is missing, too long or not plain text', () => {
    for (const name of [undefined, null, 42, '', '   ', 'x'.repeat(41), '<b>X</b>', '{brand}', 'A "B"', '-X']) {
      setBrandName('Sổ Xanh');
      setBrandName(name);
      expect(brandName(), String(name)).toBe(DEFAULT_BRAND);
    }
    setBrandName('  Sổ Xanh & Co  ');
    expect(brandName()).toBe('Sổ Xanh & Co');
  });

  // #11162: Branded<T> short-circuits plain leaves without `{` while preserving strict key, ICU, rich-tag, and
  // branded placeholder type checking (enforced by tsc --noEmit -p tsconfig.test.json).
  it('enforces strict key, ICU placeholder, rich-tag, and branded placeholder types', () => {
    const sample = {
      plain: 'Plain label',
      brandOnly: 'Welcome to {brand}',
      slugWithArg: '{brandSlug}-report-{org}.xlsx',
      coworkerWithPlural: '{gm} found {count, plural, one {# item} other {# items}}',
      richWithBrand: '{brand} <link>open</link>',
      nested: {
        withArg: 'Hello {name}',
      },
    } as const;
    const branded = brandCatalog(sample, 'Ludy');
    const t = createTranslator({ locale: 'en', messages: branded });

    expect(t('plain')).toBe('Plain label');
    expect(t('brandOnly')).toBe('Welcome to Ludy');
    expect(t('slugWithArg', { org: 'acme' })).toBe('ludy-report-acme.xlsx');
    expect(t('coworkerWithPlural', { count: 2 })).toBe(`${COWORKERS.gm} found 2 items`);
    expect(t('nested.withArg', { name: 'Lan' })).toBe('Hello Lan');
    expect(t.markup('richWithBrand', { link: (chunks) => `[${chunks}]` })).toBe('Ludy [open]');

    const realT = translatorFor('vi');
    expect(realT('common.cancel')).toBeTruthy();
    expect(realT('common.serverUnreachable')).toContain('Ludy');
    expect(realT('journal.exportFile', { org: 'acme' })).toBe('ludy-but-toan-acme.xlsx');

    // Compile-time checks: never invoked at runtime, strictly verified by tsconfig.test.json.
    const compileTimeRejections = () => {
      // @ts-expect-error unknown translation key must fail typecheck
      t('doesNotExist');
      // @ts-expect-error plain message must reject unexpected args
      t('plain', { extra: 'x' });
      // @ts-expect-error {brand} placeholder is stripped and must not be passed as an ICU arg
      t('brandOnly', { brand: 'Ludy' });
      // @ts-expect-error missing required non-branded ICU arg must fail typecheck
      t('slugWithArg');
      // @ts-expect-error {brandSlug} placeholder is stripped and must not be passed as an ICU arg
      t('slugWithArg', { brandSlug: 'ludy', org: 'acme' });
      // @ts-expect-error missing required plural count arg must fail typecheck
      t('coworkerWithPlural');
      // @ts-expect-error coworker placeholder is stripped and must not be passed as an ICU arg
      t('coworkerWithPlural', { gm: 'Vy', count: 2 });
      // @ts-expect-error plural count arg must require a number or bigint
      t('coworkerWithPlural', { count: 'two' });
      // @ts-expect-error missing required rich tag must fail typecheck
      t.markup('richWithBrand');
      // @ts-expect-error missing required nested ICU arg must fail typecheck
      t('nested.withArg');
      // @ts-expect-error unknown key on the full app catalog must fail typecheck
      realT('common.nonExistentKeyForTypeTest');
      // @ts-expect-error missing required {org} arg on the full app catalog must fail typecheck
      realT('journal.exportFile');
      // @ts-expect-error {brand} must not be passed on the full app catalog
      realT('common.serverUnreachable', { brand: 'Ludy' });

      // #11923: useTranslations enforces strict namespace, key, ICU, and lazy branded-token types without TS2589.
      const tCommon = useTranslations('common');
      const tJournal = useTranslations('journal');
      const tCommitted = useTranslations('ads.committed');
      const tRoot = useTranslations();
      tCommon('error');
      tCommon('serverUnreachable');
      tJournal('exportFile', { org: 'acme' });
      tRoot('common.reload');
      const unionCommittedKey: 'noCap' | 'capCurrency' = 'noCap' as 'noCap' | 'capCurrency';
      tCommitted(unionCommittedKey, { currency: 'VND' });
      const unionNs: 'vendors' | 'customers' | 'contacts' = 'vendors' as 'vendors' | 'customers' | 'contacts';
      const tParty = useTranslations(unionNs);
      tParty('merged', { name: 'Acme' });
      // @ts-expect-error unknown namespace must fail typecheck
      useTranslations('nonExistentNamespaceForTypeTest');
      // @ts-expect-error unknown key in namespace must fail typecheck
      tCommon('nonExistentKeyForTypeTest');
      // @ts-expect-error plain message in namespace must reject unexpected args
      tCommon('error', { extra: 'x' });
      // @ts-expect-error {brand} is stripped lazily and must not be passed to useTranslations
      tCommon('serverUnreachable', { brand: 'Ludy' });
      // @ts-expect-error missing required {org} arg in namespace must fail typecheck
      tJournal('exportFile');
    };
    expect(typeof compileTimeRejections).toBe('function');
  });
});
