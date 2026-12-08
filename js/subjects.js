// js/subjects.js
// Canonical subject normalization, exam-subject parsing, and Vietnamese name utilities.

const NON_EXAM_ROLES = new Set([
  'HỌC VỤ',
  'HOC VU',
  'NV',
  'NHÂN VIÊN',
  'NHAN VIEN',
  'GT',
  'GIÁM THỊ',
  'GIAM THI',
  'NGHỀ',
  'NGHE',
  'KHÁC',
  'KHAC',
  'BGH',
  'BAN GIÁM HIỆU',
  'VĂN PHÒNG',
  'VAN PHONG',
]);

const SUBJECT_ALIASES = [
  { key: 'VAN', patterns: ['NGỮ VĂN', 'NGU VAN', 'VĂN', 'VAN'] },
  { key: 'TOAN', patterns: ['TOÁN HỌC', 'TOAN HOC', 'TOÁN', 'TOAN'] },
  { key: 'LY', patterns: ['VẬT LÝ', 'VẬT LÍ', 'VAT LY', 'VAT LI', 'LÝ', 'LÍ', 'LY', 'LI'] },
  { key: 'HOA', patterns: ['HOÁ HỌC', 'HÓA HỌC', 'HOA HOC', 'HOÁ', 'HÓA', 'HOA'] },
  { key: 'SINH', patterns: ['SINH HỌC', 'SINH HOC', 'SINH'] },
  { key: 'SU', patterns: ['LỊCH SỬ', 'LICH SU', 'SỬ', 'SU'] },
  { key: 'DIA', patterns: ['ĐỊA LÝ', 'ĐỊA LÍ', 'ĐIA LÍ', 'ĐIA LY', 'DIA LY', 'DIA LI', 'ĐỊA', 'DIA'] },
  { key: 'ANH', patterns: ['TIẾNG ANH', 'TIENG ANH', 'NGOẠI NGỮ', 'NGOAI NGU', 'ANH', 'NN'] },
  {
    key: 'KTPL',
    patterns: [
      'GDKT-PL',
      'GDKT&PL',
      'GDKTPL',
      'KT-PL',
      'KTPL',
      'KINH TẾ PHÁP LUẬT',
      'KINH TẾ VÀ PHÁP LUẬT',
      'GDCD',
      'CD',
    ],
  },
  { key: 'TIN', patterns: ['TIN HỌC', 'TIN HOC', 'TIN'] },
  { key: 'CN', patterns: ['CÔNG NGHỆ', 'CONG NGHE', 'CN'] },
];

export function stripAccentsUpper(str) {
  if (!str) return '';
  return String(str)
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

export function cleanSubjectLabel(raw) {
  if (!raw) return '';
  return String(raw)
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Returns canonical subject key for exam matching (e.g. 'VAN', 'TOAN', 'LY', ...),
 * or null if the teacher's role is non-exam staff (Học vụ, NV, GT, Nghề, Khác).
 */
export function normalizeSubject(raw) {
  const s = stripAccentsUpper(raw);
  if (!s) return null;
  if (NON_EXAM_ROLES.has(s)) return null;

  for (const entry of SUBJECT_ALIASES) {
    for (const pat of entry.patterns) {
      if (s === pat) return entry.key;
    }
  }
  // Partial / contains match for descriptive strings (skip 'NV' so it never matches 'VĂN')
  if (s === 'NV') return null;
  for (const entry of SUBJECT_ALIASES) {
    for (const pat of entry.patterns) {
      if (pat.length >= 2 && s.includes(pat)) {
        return entry.key;
      }
    }
  }
  return null;
}

/**
 * Returns a group key for "same-subject pairing" check.
 * Exam subjects return their canonical key ('VAN', 'TOAN', ...).
 * Non-exam roles return 'ROLE:<UPPER>' so two GT or two NV are still recognized as same group if needed,
 * while distinguishing generic staff from academic subjects.
 */
export function getSubjectPairKey(raw) {
  const examKey = normalizeSubject(raw);
  if (examKey) return { key: examKey, isGenericRole: false };
  const s = stripAccentsUpper(raw);
  if (!s) return { key: '', isGenericRole: true };
  return { key: 'ROLE:' + s, isGenericRole: true };
}

/**
 * Parses combined exam session names like:
 * - "NGỮ VĂN" -> ['VAN']
 * - "HOÁ/SỬ-SINH/ĐỊA" -> ['HOA', 'SU', 'SINH', 'DIA']
 * - "LÍ/GDKT-PL/CN" -> ['LY', 'KTPL', 'CN']
 * - "HOÁ/TIN-SINH/ANH" -> ['HOA', 'TIN', 'SINH', 'ANH']
 * - "LÍ/KTPL" -> ['LY', 'KTPL']
 */
export function parseExamSubjects(sessionName) {
  if (!sessionName) return [];
  let text = stripAccentsUpper(sessionName);
  // Protect multi-word / hyphenated tokens before splitting on '-'
  text = text
    .replace(/GDKT\s*-\s*PL/g, 'GDKTPL')
    .replace(/KT\s*-\s*PL/g, 'KTPL')
    .replace(/GDKT\s*&\s*PL/g, 'GDKTPL');

  const parts = text
    .split(/[\/,;&+\-]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const keys = [];
  const seen = new Set();
  for (const part of parts) {
    const k = normalizeSubject(part);
    if (k && !seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  }
  return keys;
}

export function subjectKeyToDisplay(key) {
  const map = {
    VAN: 'Văn',
    TOAN: 'Toán',
    LY: 'Lý',
    HOA: 'Hoá',
    SINH: 'Sinh',
    SU: 'Sử',
    DIA: 'Địa',
    ANH: 'Anh',
    KTPL: 'KTPL',
    TIN: 'Tin',
    CN: 'CN',
  };
  return map[key] || key;
}

/**
 * Splits a Vietnamese full name into { ho, ten }.
 * Example: "Nguyễn Khoa Diệu HÀ" -> { ho: "Nguyễn Khoa Diệu", ten: "HÀ" }
 */
export function splitVietnameseName(fullName) {
  const cleaned = String(fullName || '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { ho: '', ten: '' };
  const tokens = cleaned.split(' ');
  if (tokens.length === 1) {
    return { ho: '', ten: tokens[0].toUpperCase() };
  }
  const ten = tokens[tokens.length - 1].toUpperCase();
  const ho = tokens.slice(0, -1).join(' ');
  return { ho, ten };
}

export function formatFullName(ho, ten) {
  const h = String(ho || '').replace(/\s+/g, ' ').trim();
  const t = String(ten || '').replace(/\s+/g, ' ').trim();
  if (h && t) return `${h} ${t}`;
  return h || t;
}

const VI_TONE_PAIRS = [
  ['hòa', 'hoà'], ['hóa', 'hoá'], ['hỏa', 'hoả'], ['hõa', 'hoã'], ['họa', 'hoạ'],
  ['tòa', 'toà'], ['tóa', 'toá'], ['tỏa', 'toả'], ['tõa', 'toã'], ['tọa', 'toạ'],
  ['xòa', 'xoà'], ['xóa', 'xoá'], ['xỏa', 'xoả'], ['xõa', 'xoã'], ['xọa', 'xoạ'],
  ['lòa', 'loà'], ['lóa', 'loá'], ['lỏa', 'loả'], ['lõa', 'loã'], ['lọa', 'loạ'],
  ['khóa', 'khoá'], ['khỏa', 'khoả'], ['khoa', 'khoa'],
  ['dọa', 'doạ'], ['ngọa', 'ngoạ'], ['đọa', 'đoạ'], ['thỏa', 'thoả'], ['soạn', 'soạn'],
  ['hòe', 'hoè'], ['hóe', 'hoé'], ['hỏe', 'hoẻ'], ['hõe', 'hoẽ'], ['họe', 'hoẹ'],
  ['lòe', 'loè'], ['lóe', 'loé'], ['lỏe', 'loẻ'], ['lõe', 'loẽ'], ['lọe', 'loẹ'],
  ['xòe', 'xoè'], ['xóe', 'xoé'], ['xỏe', 'xoẻ'], ['xõe', 'xoẽ'], ['xọe', 'xoẹ'],
  ['khòe', 'khoè'], ['khóe', 'khoé'], ['khỏe', 'khoẻ'],
  ['thùy', 'thuỳ'], ['thúy', 'thuý'], ['thủy', 'thuỷ'], ['thũy', 'thuỹ'], ['thụy', 'thuỵ'],
  ['hùy', 'huỳ'], ['húy', 'huý'], ['hủy', 'huỷ'], ['hũy', 'huỹ'], ['hụy', 'huỵ'],
  ['lùy', 'luỳ'], ['lúy', 'luý'], ['lủy', 'luỷ'], ['lũy', 'luỹ'], ['lụy', 'luỵ'],
  ['qùy', 'quỳ'], ['qúy', 'quý'], ['qủy', 'quỷ'], ['qũy', 'quỹ'], ['qụy', 'quỵ'],
  ['tùy', 'tuỳ'], ['túy', 'tuý'], ['tủy', 'tuỷ'], ['tũy', 'tuỹ'], ['tụy', 'tuỵ'],
  ['ngụy', 'nguỵ'], ['ngúy', 'nguý'], ['nụy', 'nuỵ'], ['suy', 'suy'],
  ['òa', 'oà'], ['óa', 'oá'], ['ỏa', 'oả'], ['õa', 'oã'], ['ọa', 'oạ'],
  ['òe', 'oè'], ['óe', 'oé'], ['ỏe', 'oẻ'], ['õe', 'oẽ'], ['ọe', 'oẹ'],
  ['ùy', 'uỳ'], ['úy', 'uý'], ['ủy', 'uỷ'], ['ũy', 'uỹ'], ['ụy', 'uỵ'],
];

/**
 * Standardizes Vietnamese diphthong tone placement (old/new style) in lowercase or mixed case.
 */
export function normalizeViTone(str) {
  let out = String(str || '').normalize('NFC');
  for (const [modern, oldStyle] of VI_TONE_PAIRS) {
    out = out.replaceAll(modern, oldStyle).replaceAll(modern.toUpperCase(), oldStyle.toUpperCase());
  }
  return out;
}

/**
 * Canonical lowercase Vietnamese person name for reliable cross-file matching
 * (NFC + unified tone placement + collapsed spaces).
 */
export function normalizeViName(str) {
  return normalizeViTone(str).replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Normalizes teacher classification into: 'Biên chế' | 'Nhân viên' | 'Thỉnh giảng'.
 */
export function normalizeCategory(raw) {
  const up = stripAccentsUpper(raw);
  if (!up) return 'Biên chế';
  if (up.includes('THỈNH GIẢNG') || up.includes('THINH GIANG') || up === 'TG') return 'Thỉnh giảng';
  if (up.includes('NHÂN VIÊN') || up.includes('NHAN VIEN') || up === 'NV') return 'Nhân viên';
  if (up.includes('BIÊN CHẾ') || up.includes('BIEN CHE') || up === 'BC') return 'Biên chế';
  return cleanSubjectLabel(raw) || 'Biên chế';
}

/**
 * Normalizes teacher role into: 'VP' | 'GS' | 'GT'.
 */
export function normalizeRole(raw) {
  const up = stripAccentsUpper(raw);
  if (up === 'VP' || up.includes('VĂN PHÒNG') || up.includes('VAN PHONG')) return 'VP';
  if (up === 'GS' || up.includes('GIÁM SÁT') || up.includes('GIAM SAT')) return 'GS';
  return 'GT';
}

/**
 * Natural sort comparator for room names: P1, P2, ..., P10, P11, P14, CN1, CN2, HT1, HT2, P201...
 */
export function compareRoomNames(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  const ra = sa.match(/^([^\d]*)(\d+)(.*)$/);
  const rb = sb.match(/^([^\d]*)(\d+)(.*)$/);
  if (ra && rb) {
    const pa = ra[1].trim().toUpperCase();
    const pb = rb[1].trim().toUpperCase();
    const rank = (p) => (p === '' || p === 'P' || p === 'PHÒNG' || p === 'PHONG' ? 0 : 1);
    if (rank(pa) !== rank(pb)) return rank(pa) - rank(pb);
    if (pa !== pb) return pa.localeCompare(pb, 'vi');
    const na = parseInt(ra[2], 10);
    const nb = parseInt(rb[2], 10);
    if (na !== nb) return na - nb;
    return ra[3].localeCompare(rb[3], 'vi');
  }
  return sa.localeCompare(sb, 'vi');
}
