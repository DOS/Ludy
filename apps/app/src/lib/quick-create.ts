// SPDX-License-Identifier: AGPL-3.0-only
// Universal quick-create `+` actions for the Global Top Bar and mobile shell (#4926):
// filtered strictly by enabled org modules and the caller's role (viewers see no write actions).
import type { NavIconName } from '@ludy/ui/components/nav-icon';
import type { Role } from './members.ts';

export type QuickCreateItemId =
  | 'uploadDocument'
  | 'recordExpense'
  | 'createSalesInvoice'
  | 'importBankStatement'
  | 'paySupplier'
  | 'fileVat'
  | 'runPayroll'
  | 'quickCapture'
  | 'newTeamTask'
  | 'newNote'
  | 'newContact'
  | 'newDeal'
  | 'newSignEnvelope';

export type QuickCreateTarget =
  | '/$slug/inbox'
  | '/$slug/vouchers'
  | '/$slug/sales-invoices'
  | '/$slug/bank'
  | '/$slug/vendors'
  | '/$slug/vat'
  | '/$slug/hr/payroll'
  | '/$slug/tasks'
  | '/$slug/notes'
  | '/$slug/contacts'
  | '/$slug/deals'
  | '/$slug/sign/envelopes';

export type QuickCreateItem =
  | {
      readonly id: 'quickCapture';
      readonly kind: 'action';
      readonly icon: NavIconName;
      readonly shortcut: string;
    }
  | {
      readonly id: Exclude<QuickCreateItemId, 'quickCapture'>;
      readonly kind: 'link';
      readonly to: QuickCreateTarget;
      readonly search?: Readonly<Record<string, string>>;
      // The card or panel of the target the link brings into view (lean nav F10, #4800).
      readonly hash?: string;
      readonly icon: NavIconName;
    };

/** Build the ordered quick-create actions visible to the member in the current org. */
export function buildQuickCreateItems(input: {
  modules: readonly string[];
  role: Role | undefined;
  canCreateTeamTask: boolean;
  canQuickCapture: boolean;
  isGlobalPack?: boolean | undefined;
}): QuickCreateItem[] {
  const { modules, role, canCreateTeamTask, canQuickCapture, isGlobalPack = false } = input;
  if (!role || role === 'viewer') return [];

  const has = (mod: string) => modules.includes(mod);
  // Paying a supplier, filing the VAT return and running payroll are owners' and admins' (the payable panel, the filing and the payroll screen are theirs).
  const manager = role === 'owner' || role === 'admin';
  const items: QuickCreateItem[] = [];

  if (has('finance')) {
    items.push({ id: 'uploadDocument', kind: 'link', to: '/$slug/inbox', icon: 'documents' });
    items.push({
      id: 'recordExpense',
      kind: 'link',
      to: '/$slug/vouchers',
      search: { type: 'cash_payment' },
      icon: 'vouchers',
    });
    items.push({ id: 'createSalesInvoice', kind: 'link', to: '/$slug/sales-invoices', icon: 'salesInvoices' });
    items.push({ id: 'importBankStatement', kind: 'link', to: '/$slug/bank', icon: 'bank' });
    // The "Hóa đơn cần chi" panel of Mua hàng: paying a supplier starts in one click, where it took about nine over three screens.
    if (manager) items.push({ id: 'paySupplier', kind: 'link', to: '/$slug/vendors', hash: 'supplier-payable', icon: 'vendors' });
    // Filing is the permission `finance.vat.file`, which the Thuế screen checks for its own actions; the shortcut is for the roles that hold it by default. Hidden for Global orgs (#11156).
    if (manager && !isGlobalPack) items.push({ id: 'fileVat', kind: 'link', to: '/$slug/vat', icon: 'vat' });
  }
  if (has('notes') && canQuickCapture) {
    items.push({ id: 'quickCapture', kind: 'action', icon: 'myWork', shortcut: 'Alt+Q' });
  }
  if (canCreateTeamTask) {
    items.push({ id: 'newTeamTask', kind: 'link', to: '/$slug/tasks', search: { new: '1' }, icon: 'tasks' });
  }
  if (has('notes')) {
    items.push({ id: 'newNote', kind: 'link', to: '/$slug/notes', icon: 'notes' });
  }
  if (has('crm')) {
    items.push({ id: 'newContact', kind: 'link', to: '/$slug/contacts', icon: 'contacts' });
    items.push({ id: 'newDeal', kind: 'link', to: '/$slug/deals', icon: 'deals' });
  }
  if (has('hr') && manager) {
    items.push({ id: 'runPayroll', kind: 'link', to: '/$slug/hr/payroll', icon: 'payroll' });
  }
  if (has('sign')) {
    items.push({ id: 'newSignEnvelope', kind: 'link', to: '/$slug/sign/envelopes', icon: 'signEnvelopes' });
  }

  return items;
}

// The jobs Home puts in the thumb row on a phone (#4784), named by the job and not by the screen (lean nav F10, #4800): Tải hóa đơn mua, Tạo hóa đơn bán, Nhập sao kê ngân hàng, Trả nhà cung cấp, Khai thuế GTGT, then
// Chạy lương (Nhân sự on) and Gửi ký hợp đồng (eSign on); the phone shows the first four that apply. A job of an app that is off, or that the role may not do, is never shown, and nothing else fills its place except,
// for an org with no finance, the contact of the CRM, last: the rest stays in the `+` menu. Links only, so the row is plain navigation, and each opens the screen where the coworker has already read, matched or drafted.
export const HOME_CREATE_ORDER: readonly Exclude<QuickCreateItemId, 'quickCapture'>[] = [
  'uploadDocument',
  'createSalesInvoice',
  'importBankStatement',
  'paySupplier',
  'fileVat',
  'runPayroll',
  'newSignEnvelope',
  'newContact',
];

// The phone row shows the first four jobs that apply, the desktop row the first five (lean nav F10, #4800).
export const HOME_CREATE_MAX = 4;
export const HOME_CREATE_DESKTOP_MAX = 5;

export type QuickCreateLink = Extract<QuickCreateItem, { kind: 'link' }>;

/** The create links of the phone Home row, from the member's own quick-create items (so an app that is off or a viewer's role shows none). */
export function homeCreateItems(items: readonly QuickCreateItem[], max = HOME_CREATE_MAX): QuickCreateLink[] {
  if (max <= 0) return [];
  const links = items.filter((item): item is QuickCreateLink => item.kind === 'link');
  const picked: QuickCreateLink[] = [];
  for (const id of HOME_CREATE_ORDER) {
    const found = links.find((item) => item.id === id);
    if (found) picked.push(found);
    if (picked.length === max) break;
  }
  return picked;
}
