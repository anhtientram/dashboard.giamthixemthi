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
