// SPDX-License-Identifier: AGPL-3.0-only
// Official Viettel Post 63-province IDs verified against GET https://partner.viettelpost.vn/v2/categories/listProvinceById?provinceId=-1 (2026-12-24).
// Shared between CRM quote validation, approval-card rendering, and tests so province names and IDs cannot diverge.

export const VIETTEL_POST_PROVINCE_IDS: Readonly<Record<string, number>> = Object.freeze({
  'ha noi': 1,
  'ho chi minh': 2,
  'tp ho chi minh': 2,
  'tp hcm': 2,
  hcm: 2,
  'sai gon': 2,
  'hai phong': 3,
  'da nang': 4,
  'can tho': 5,
  'tien giang': 6,
  'hau giang': 8,
  'dak nong': 9,
  'vinh phuc': 10,
  'bac ninh': 11,
  'hai duong': 12,
  'hung yen': 13,
  'ha nam': 14,
  'nam dinh': 15,
  'thai binh': 16,
  'ninh binh': 17,
  'ha giang': 18,
  'cao bang': 19,
  'lao cai': 20,
  'bac kan': 21,
  'lang son': 22,
  'tuyen quang': 23,
  'yen bai': 24,
  'thai nguyen': 25,
  'phu tho': 26,
  'bac giang': 27,
  'quang ninh': 28,
  'lai chau': 29,
  'son la': 30,
  'hoa binh': 31,
  'thanh hoa': 32,
  'nghe an': 33,
  'ha tinh': 34,
  'quang binh': 35,
  'quang tri': 36,
  'thua thien hue': 37,
  hue: 37,
  'quang nam': 38,
  'quang ngai': 39,
  'binh dinh': 40,
  'phu yen': 41,
  'khanh hoa': 42,
  'kon tum': 43,
  'gia lai': 44,
  'dak lak': 45,
  'lam dong': 46,
  'ninh thuan': 47,
  'binh phuoc': 48,
  'tay ninh': 49,
  'binh duong': 50,
  'dong nai': 51,
  'binh thuan': 52,
  'ba ria vung tau': 53,
  'vung tau': 53,
  'long an': 54,
  'dong thap': 55,
  'an giang': 56,
  'vinh long': 57,
  'ben tre': 58,
  'kien giang': 59,
  'tra vinh': 60,
  'soc trang': 61,
  'bac lieu': 62,
  'ca mau': 63,
  'dien bien': 64,
});

const VIETTEL_POST_PROVINCE_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: 'Hà Nội',
  2: 'TP. Hồ Chí Minh',
  3: 'Hải Phòng',
  4: 'Đà Nẵng',
  5: 'Cần Thơ',
  6: 'Tiền Giang',
  8: 'Hậu Giang',
  9: 'Đắk Nông',
  10: 'Vĩnh Phúc',
  11: 'Bắc Ninh',
  12: 'Hải Dương',
  13: 'Hưng Yên',
  14: 'Hà Nam',
  15: 'Nam Định',
  16: 'Thái Bình',
  17: 'Ninh Bình',
  18: 'Hà Giang',
  19: 'Cao Bằng',
  20: 'Lào Cai',
  21: 'Bắc Kạn',
  22: 'Lạng Sơn',
  23: 'Tuyên Quang',
  24: 'Yên Bái',
  25: 'Thái Nguyên',
  26: 'Phú Thọ',
  27: 'Bắc Giang',
  28: 'Quảng Ninh',
  29: 'Lai Châu',
  30: 'Sơn La',
  31: 'Hòa Bình',
  32: 'Thanh Hóa',
  33: 'Nghệ An',
  34: 'Hà Tĩnh',
  35: 'Quảng Bình',
  36: 'Quảng Trị',
  37: 'Thừa Thiên Huế',
  38: 'Quảng Nam',
  39: 'Quảng Ngãi',
  40: 'Bình Định',
  41: 'Phú Yên',
  42: 'Khánh Hòa',
  43: 'Kon Tum',
  44: 'Gia Lai',
  45: 'Đắk Lắk',
  46: 'Lâm Đồng',
  47: 'Ninh Thuận',
  48: 'Bình Phước',
  49: 'Tây Ninh',
  50: 'Bình Dương',
  51: 'Đồng Nai',
  52: 'Bình Thuận',
  53: 'Bà Rịa - Vũng Tàu',
  54: 'Long An',
  55: 'Đồng Tháp',
  56: 'An Giang',
  57: 'Vĩnh Long',
  58: 'Bến Tre',
  59: 'Kiên Giang',
  60: 'Trà Vinh',
  61: 'Sóc Trăng',
  62: 'Bạc Liêu',
  63: 'Cà Mau',
  64: 'Điện Biên',
});

function normalizeProvinceKey(name: string): string {
  const base = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (Object.hasOwn(VIETTEL_POST_PROVINCE_IDS, base)) return base;
  return base.replace(/^(?:tinh|thanh pho|tp)\s+/, '').trim();
}

export function resolveViettelPostProvinceId(provinceId?: number | null, provinceName?: string | null): number | null {
  if (typeof provinceId === 'number' && Number.isInteger(provinceId) && provinceId > 0) return provinceId;
  if (typeof provinceName !== 'string' || !provinceName.trim()) return null;
  const key = normalizeProvinceKey(provinceName);
  return Object.hasOwn(VIETTEL_POST_PROVINCE_IDS, key) ? (VIETTEL_POST_PROVINCE_IDS[key] ?? null) : null;
}

export function viettelPostProvinceNameById(provinceId: number): string | null {
  return Object.hasOwn(VIETTEL_POST_PROVINCE_NAMES, provinceId) ? (VIETTEL_POST_PROVINCE_NAMES[provinceId] ?? null) : null;
}
