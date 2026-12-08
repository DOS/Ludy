// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15F Slice 1 (#7604, Refs #7603): 1-click VN SME Custom Field Packs, dedupe/cap planning, and reorder helpers.
import {
  PROJECT_CUSTOM_FIELDS_MAX,
  type ProjectCustomField,
  type ProjectCustomFieldOption,
  type ProjectCustomFieldType,
} from '@ludy/kernel-contract';

export type ProjectCustomFieldPackId =
  | 'agency_client'
  | 'software_release'
  | 'marketing_campaign'
  | 'order_ops';

export interface ProjectCustomFieldPresetItem {
  key: string;
  name: string;
  fieldType: ProjectCustomFieldType;
  options?: readonly ProjectCustomFieldOption[];
  showOnCard: boolean;
  showInPortal: boolean;
}

export interface ProjectCustomFieldPack {
  id: ProjectCustomFieldPackId;
  fields: readonly ProjectCustomFieldPresetItem[];
}

export const VN_SME_FIELD_PACKS: readonly ProjectCustomFieldPack[] = [
  {
    id: 'agency_client',
    fields: [
      {
        key: 'khach_hang',
        name: 'Khách hàng',
        fieldType: 'text',
        showOnCard: false,
        showInPortal: false,
      },
      {
        key: 'ngan_sach',
        name: 'Ngân sách',
        fieldType: 'money',
        showOnCard: true,
        showInPortal: false,
      },
      {
        key: 'han_nghiem_thu',
        name: 'Hạn nghiệm thu',
        fieldType: 'date',
        showOnCard: true,
        showInPortal: true,
      },
      {
        key: 'kenh_giao_tiep',
        name: 'Kênh giao tiếp',
        fieldType: 'select',
        options: [
          { key: 'zalo', label: 'Zalo', colorToken: 'label-blue' },
          { key: 'email', label: 'Email', colorToken: 'label-teal' },
          { key: 'hop_truc_tiep', label: 'Họp trực tiếp', colorToken: 'label-purple' },
        ],
        showOnCard: false,
        showInPortal: false,
      },
    ],
  },
  {
    id: 'software_release',
    fields: [
      {
        key: 'phien_ban',
        name: 'Phiên bản',
        fieldType: 'text',
        showOnCard: true,
        showInPortal: true,
      },
      {
        key: 'moi_truong',
        name: 'Môi trường',
        fieldType: 'select',
        options: [
          { key: 'dev', label: 'Dev', colorToken: 'neutral' },
          { key: 'staging', label: 'Staging', colorToken: 'warning' },
          { key: 'prod', label: 'Prod', colorToken: 'success' },
        ],
        showOnCard: false,
        showInPortal: false,
      },
      {
        key: 'link_tai_lieu',
        name: 'Link tài liệu',
        fieldType: 'url',
        showOnCard: false,
        showInPortal: false,
      },
      {
        key: 'da_kiem_thu',
        name: 'Đã kiểm thử',
        fieldType: 'checkbox',
        showOnCard: true,
        showInPortal: false,
      },
    ],
  },
  {
    id: 'marketing_campaign',
    fields: [
      {
        key: 'kenh_chay',
        name: 'Kênh chạy',
        fieldType: 'multi_select',
        options: [
          { key: 'facebook', label: 'Facebook', colorToken: 'label-blue' },
          { key: 'tiktok', label: 'TikTok', colorToken: 'label-pink' },
          { key: 'google', label: 'Google', colorToken: 'label-green' },
          { key: 'zalo', label: 'Zalo', colorToken: 'label-teal' },
        ],
        showOnCard: false,
        showInPortal: false,
      },
      {
        key: 'ngan_sach_qc',
        name: 'Ngân sách QC',
        fieldType: 'money',
        showOnCard: true,
        showInPortal: false,
      },
      {
        key: 'kpi_muc_tieu',
        name: 'KPI mục tiêu',
        fieldType: 'number',
        showOnCard: false,
        showInPortal: false,
      },
      {
        key: 'link_thiet_ke',
        name: 'Link thiết kế',
        fieldType: 'url',
        showOnCard: false,
        showInPortal: false,
      },
    ],
  },
  {
    id: 'order_ops',
    fields: [
      {
        key: 'ma_don',
        name: 'Mã đơn',
        fieldType: 'text',
        showOnCard: true,
        showInPortal: false,
      },
      {
        key: 'gia_tri_don',
        name: 'Giá trị đơn',
        fieldType: 'money',
        showOnCard: true,
        showInPortal: false,
      },
      {
        key: 'trang_thai_giao',
        name: 'Trạng thái giao',
        fieldType: 'select',
        options: [
          { key: 'cho_lay', label: 'Chờ lấy', colorToken: 'neutral' },
          { key: 'dang_giao', label: 'Đang giao', colorToken: 'primary' },
          { key: 'da_giao', label: 'Đã giao', colorToken: 'success' },
          { key: 'hoan', label: 'Hoàn', colorToken: 'destructive' },
        ],
        showOnCard: false,
        showInPortal: true,
      },
      {
        key: 'da_thu_tien',
        name: 'Đã thu tiền',
        fieldType: 'checkbox',
        showOnCard: false,
        showInPortal: false,
      },
    ],
  },
];

export interface FieldPackInstallPlan {
  toCreate: ProjectCustomFieldPresetItem[];
  missingCount: number;
  skippedCount: number;
  remainingSlots: number;
  exceedsCap: boolean;
}

export function planFieldPackInstall(
  pack: ProjectCustomFieldPack,
  activeFields: readonly Pick<ProjectCustomField, 'key' | 'name'>[],
  maxFields = PROJECT_CUSTOM_FIELDS_MAX,
): FieldPackInstallPlan {
  const activeKeys = new Set(activeFields.map((f) => f.key.trim().toLowerCase()));
  const activeNames = new Set(activeFields.map((f) => f.name.trim().toLowerCase()));

  const missing: ProjectCustomFieldPresetItem[] = [];
  let skippedCount = 0;

  for (const item of pack.fields) {
    if (activeKeys.has(item.key.toLowerCase()) || activeNames.has(item.name.toLowerCase())) {
      skippedCount += 1;
    } else {
      missing.push(item);
    }
  }

  const remainingSlots = Math.max(0, maxFields - activeFields.length);
  const toCreate = missing.slice(0, remainingSlots);

  return {
    toCreate,
    missingCount: missing.length,
    skippedCount,
    remainingSlots,
    exceedsCap: missing.length > remainingSlots,
  };
}

export function reorderCustomFieldIds(
  activeFieldIds: readonly string[],
  index: number,
  direction: 'up' | 'down',
): string[] | null {
  if (index < 0 || index >= activeFieldIds.length) return null;
  const targetIndex = direction === 'up' ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= activeFieldIds.length) return null;
  const next = [...activeFieldIds];
  const current = next[index];
  const target = next[targetIndex];
  if (current === undefined || target === undefined) return null;
  next[index] = target;
  next[targetIndex] = current;
  return next;
}
