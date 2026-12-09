// js/smart-filter.js
// Master Roster (9-col) importer/exporter, 18-Shift Matrix importer, Vietnamese name/subject matcher,
// 3-Tier Smart Invigilator Filter Engine (VP+NV / Biên chế / Thỉnh giảng 3-5 periods),
// Intelligent Room Assignment Proposer, 7-Rule Conflict Auditor, Plan Comparator & Dashboard Metrics.

import { matchesRoomQuery, nextId } from './importers.js';
import { deepClone, generateTeacherCode, normalizeMasterTeacherRecord } from './store-smart.js';
import {
  cleanSubjectLabel,
  compareRoomNames,
  formatFullName,
  normalizeCategory,
  normalizeRole,
  normalizeSubject,
  normalizeViName,
  parseExamSubjects,
  splitVietnameseName,
  stripAccentsUpper,
} from './subjects.js';
import { buildMergedAccessor, colIndexToLetters, readXlsx, writeStyledXlsx } from './zip-xlsx.js';

// ============================================================================
// CSV HELPER (RFC-like quote support)
// ============================================================================
function parseCsv2D(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const sep = lines[0].includes('\t') ? '\t' : lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',';
  return lines.map((line) => {
    const res = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === sep && !inQuotes) {
        res.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    res.push(cur.trim());
    return res;
  });
}

function sheetTo2D(sheet) {
  const rows = [];
  for (let r = 1; r <= sheet.maxRow; r++) {
    const arr = [];
    const rm = sheet.rowsMap.get(r);
    for (let c = 1; c <= sheet.maxCol; c++) {
      arr.push(rm ? rm.get(c) ?? '' : '');
    }
    rows.push(arr);
  }
  return rows;
}

// ============================================================================
// 1. MASTER TEACHER ROSTER IMPORTER / MERGER / EXPORTER
// ============================================================================
export function parseMasterRoster2D(rows2D) {
  if (!rows2D || rows2D.length === 0) return null;
  let headerIdx = -1;
  let colMap = {};

  for (let r = 0; r < Math.min(20, rows2D.length); r++) {
    const row = rows2D[r];
    if (!row) continue;
    const found = {};
    row.forEach((cell, cIdx) => {
      const up = stripAccentsUpper(cell);
      if (!up) return;
      if (up === 'STT' || up === 'TT') found.stt = cIdx;
      else if (up === 'HỌ' || up === 'HO' || up.includes('HỌ ĐỆM') || up.includes('HO DEM')) found.ho = cIdx;
      else if (up === 'TÊN' || up === 'TEN') found.ten = cIdx;
      else if (up.includes('HỌ VÀ TÊN') || up.includes('HO VA TEN') || up.includes('HỌ TÊN')) found.fullName = cIdx;
      else if (up.includes('MÔN') || up.includes('MON') || up.includes('CHUYÊN MÔN')) found.subject = cIdx;
      else if (up.includes('VAI TRÒ') || up.includes('VAI TRO')) found.role = cIdx;
      else if (up.includes('SỨC KHOẺ') || up.includes('SUC KHOE') || up.includes('KHOẺ YẾU')) found.health = cIdx;
      else if (up.includes('PHÒNG ƯU TIÊN') || up.includes('PHONG UU TIEN')) found.allowedRooms = cIdx;
      else if (up.includes('GHI CHÚ') || up.includes('GHI CHU')) found.note = cIdx;
      else if (up.includes('PHÂN LOẠI') || up.includes('PHAN LOAI')) found.category = cIdx;
    });
    if (
      (found.fullName !== undefined || (found.ho !== undefined && found.ten !== undefined)) &&
      (found.subject !== undefined || found.category !== undefined || found.role !== undefined)
    ) {
      headerIdx = r;
      colMap = found;
      break;
    }
  }

  if (headerIdx < 0) return null;

  const parsed = [];
  for (let r = headerIdx + 1; r < rows2D.length; r++) {
    const row = rows2D[r];
    if (!row) continue;
    let ho = '';
    let ten = '';
    if (colMap.ho !== undefined && colMap.ten !== undefined) {
      ho = String(row[colMap.ho] || '').normalize('NFC').replace(/\s+/g, ' ').trim();
      ten = String(row[colMap.ten] || '').normalize('NFC').replace(/\s+/g, ' ').trim().toUpperCase();
    } else if (colMap.fullName !== undefined) {
      const sp = splitVietnameseName(row[colMap.fullName]);
      ho = sp.ho;
      ten = sp.ten;
    }
    if (!ho && !ten) continue;
    const upCheck = stripAccentsUpper(`${ho} ${ten}`);
    if (upCheck.includes('TỔNG CỘNG') || upCheck.includes('TONG CONG')) break;

    const subject = colMap.subject !== undefined ? cleanSubjectLabel(row[colMap.subject]) : 'Khác';
    const roleRaw = colMap.role !== undefined ? String(row[colMap.role] || '') : 'GT';
    const categoryRaw = colMap.category !== undefined ? String(row[colMap.category] || '') : '';
    const healthRaw = colMap.health !== undefined ? stripAccentsUpper(row[colMap.health]) : '';
    const healthLimited =
      healthRaw === 'X' ||
      healthRaw === '1' ||
      healthRaw === 'CÓ' ||
      healthRaw === 'CO' ||
      healthRaw === 'TRUE' ||
      healthRaw.includes('YẾU');
    const allowedStr = colMap.allowedRooms !== undefined ? String(row[colMap.allowedRooms] || '') : '';
    const allowedRoomNames = allowedStr
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const note = colMap.note !== undefined ? String(row[colMap.note] || '').trim() : '';

    parsed.push({
      rowNumber: r + 1,
      ho,
      ten,
      fullName: formatFullName(ho, ten),
      subject: subject || 'Khác',
      role: normalizeRole(roleRaw),
      category: normalizeCategory(categoryRaw || (stripAccentsUpper(roleRaw).includes('NV') ? 'Nhân viên' : 'Biên chế')),
      healthLimited,
      allowedRoomNames,
      note,
    });
  }

  return parsed.length > 0 ? parsed : null;
}

export function subjectsCompatible(subjA, subjB) {
  const ka = normalizeSubject(subjA);
  const kb = normalizeSubject(subjB);
  if (ka && kb) return ka === kb;
  return normalizeViName(subjA) === normalizeViName(subjB);
}

export async function importMasterRosterXlsx(arrayBuffer, filename = '', existingTeachers = []) {
  const lower = filename.toLowerCase();
  let parsedRows = null;
  let sheetName = 'CSV';

  if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    const text = new TextDecoder('utf-8').decode(arrayBuffer);
    parsedRows = parseMasterRoster2D(parseCsv2D(text));
  } else {
    const wb = await readXlsx(arrayBuffer);
    // Prioritize DS_GIAO_VIEN sheet first
    const ordered = [...wb.sheets].sort((a, b) => {
      const an = stripAccentsUpper(a.name).includes('DS_GIAO_VIEN') || stripAccentsUpper(a.name).includes('GIAO VIEN') ? 0 : 1;
      const bn = stripAccentsUpper(b.name).includes('DS_GIAO_VIEN') || stripAccentsUpper(b.name).includes('GIAO VIEN') ? 0 : 1;
      return an - bn;
    });
    for (const sh of ordered) {
      const res = parseMasterRoster2D(sheetTo2D(sh));
      if (res) {
        parsedRows = res;
        sheetName = sh.name;
        break;
      }
    }
  }

  if (!parsedRows) {
    throw new Error(
      'Không nhận diện được bảng Danh sách giáo viên (cần sheet DS_GIAO_VIEN hoặc các cột HỌ, TÊN, MÔN DẠY, VAI TRÒ, Phân loại).'
    );
  }

  // Analyze duplicates inside file AND against existing master roster
  const existingByName = new Map();
  existingTeachers.forEach((t) => {
    const k = normalizeViName(formatFullName(t.ho, t.ten));
    if (!existingByName.has(k)) existingByName.set(k, []);
    existingByName.get(k).push(t);
  });

  const fileByName = new Map();
  const internalExactDup = [];
  const exactExistingMatches = [];
  const sameNameDiffSubject = [];
  const brandNew = [];

  parsedRows.forEach((row) => {
    const nk = normalizeViName(row.fullName);
    const seenInFile = fileByName.get(nk) || [];
    if (seenInFile.length > 0) {
      const sameSubj = seenInFile.find((prev) => subjectsCompatible(prev.subject, row.subject));
      if (sameSubj) {
        internalExactDup.push({ row, existing: sameSubj });
      } else {
        sameNameDiffSubject.push({
          scope: 'trong file',
          fullName: row.fullName,
          subjects: [...seenInFile.map((x) => x.subject), row.subject],
        });
      }
    }
    seenInFile.push(row);
    fileByName.set(nk, seenInFile);

    const dbHits = existingByName.get(nk) || [];
    if (dbHits.length > 0) {
      const exact = dbHits.find((t) => subjectsCompatible(t.subject, row.subject));
      if (exact) {
        exactExistingMatches.push({ row, masterTeacher: exact });
      } else {
        sameNameDiffSubject.push({
          scope: 'với CSDL gốc',
          fullName: row.fullName,
          subjects: [...dbHits.map((x) => x.subject), row.subject],
        });
        brandNew.push(row);
      }
    } else {
      brandNew.push(row);
    }
  });

  return {
    sheetName,
    filename,
    rows: parsedRows,
    analysis: {
      total: parsedRows.length,
      internalExactDup,
      exactExistingMatches,
      sameNameDiffSubject,
      brandNew,
    },
  };
}

/**
 * Merges imported rows into masterDb preserving existing internal GVxxx codes & IDs.
 * Note: Duplicate names with DIFFERENT subjects get distinct internal codes (never merged).
 */
export function mergeMasterRoster(masterDb, incomingRows, strategy = 'upsert') {
  const db = deepClone(masterDb);
  if (!Array.isArray(db.teachers)) db.teachers = [];

  if (strategy === 'replace_all') {
    db.teachers = [];
    db.nextCodeNum = 1;
    const seenExact = new Set();
    for (const r of incomingRows) {
      const exactKey = `${normalizeViName(formatFullName(r.ho, r.ten))}|${normalizeSubject(r.subject) || normalizeViName(r.subject)}`;
      if (seenExact.has(exactKey)) continue;
      seenExact.add(exactKey);
      const code = generateTeacherCode(db);
      db.teachers.push(normalizeMasterTeacherRecord({ ...r, code }, db));
    }
    return { db, added: db.teachers.length, updated: 0, skipped: incomingRows.length - db.teachers.length };
  }

  let added = 0;
  let updated = 0;
  let skipped = 0;

  // Track exact match within existing DB
  const existingByName = new Map();
  db.teachers.forEach((t) => {
    const k = normalizeViName(formatFullName(t.ho, t.ten));
    if (!existingByName.has(k)) existingByName.set(k, []);
    existingByName.get(k).push(t);
  });

  const seenImportExact = new Set();
  for (const r of incomingRows) {
    const nameKey = normalizeViName(formatFullName(r.ho, r.ten));
    const exactKey = `${nameKey}|${normalizeSubject(r.subject) || normalizeViName(r.subject)}`;
    if (seenImportExact.has(exactKey)) {
      skipped++;
      continue;
    }
    seenImportExact.add(exactKey);

    const hits = existingByName.get(nameKey) || [];
    const exactTarget = hits.find((t) => subjectsCompatible(t.subject, r.subject));

    if (exactTarget) {
      if (strategy === 'upsert') {
        Object.assign(
          exactTarget,
          normalizeMasterTeacherRecord(
            {
              ...exactTarget,
              ...r,
              id: exactTarget.id,
              code: exactTarget.code,
              createdAt: exactTarget.createdAt,
            },
            db
          )
        );
        updated++;
      } else {
        skipped++;
      }
    } else {
      const code = generateTeacherCode(db);
      const rec = normalizeMasterTeacherRecord({ ...r, code }, db);
      db.teachers.push(rec);
      if (!existingByName.has(nameKey)) existingByName.set(nameKey, []);
      existingByName.get(nameKey).push(rec);
      added++;
    }
  }

  return { db, added, updated, skipped };
}

export async function exportMasterRosterXlsx(teachers = []) {
  const rows = [
    { height: 24, cells: { 1: { v: 'DANH SÁCH GIÁO VIÊN TOÀN TRƯỜNG (DỮ LIỆU GỐC HỆ THỐNG)', s: 'title' } } },
    {
      height: 18,
      cells: {
        1: {
          v: `Xuất từ Smart Invigilator Allocation · Tổng số: ${teachers.length} giáo viên / nhân viên`,
          s: 'note',
        },
      },
    },
    {
      height: 24,
      cells: {
        1: { v: 'STT', s: 'th' },
        2: { v: 'HỌ', s: 'th' },
        3: { v: 'TÊN', s: 'th' },
        4: { v: 'MÔN DẠY', s: 'th' },
        5: { v: 'VAI TRÒ', s: 'th' },
        6: { v: 'SỨC KHOẺ YẾU', s: 'th' },
        7: { v: 'PHÒNG ƯU TIÊN', s: 'th' },
        8: { v: 'GHI CHÚ', s: 'th' },
        9: { v: 'Phân loại', s: 'th' },
      },
    },
    ...teachers.map((t, i) => ({
      height: 21,
      cells: {
        1: { v: i + 1, s: 'tdCenter' },
        2: { v: t.ho || '', s: 'tdLeft' },
        3: { v: t.ten || '', s: 'tdLeft' },
        4: { v: t.subject || '', s: 'tdCenter' },
        5: { v: t.role || 'GT', s: 'tdCenter' },
        6: { v: t.healthLimited ? 'x' : '', s: 'tdCenter' },
        7: { v: (t.allowedRoomNames || []).join(', '), s: 'tdCenter' },
        8: { v: t.note || '', s: 'tdLeft' },
        9: { v: t.category || 'Biên chế', s: 'tdCenter' },
      },
    })),
  ];

  return writeStyledXlsx({
    sheets: [
      {
        name: 'DS_GIAO_VIEN',
        cols: [
          { width: 6 },
          { width: 22 },
          { width: 14 },
          { width: 14 },
          { width: 11 },
          { width: 14 },
          { width: 24 },
          { width: 24 },
          { width: 15 },
        ],
        rows,
        merges: ['A1:I1', 'A2:I2'],
        pageSetup: { orientation: 'landscape' },
        printTitles: '$1:$3',
      },
    ],
  });
}

// ============================================================================
// 2. SHIFT NORMALIZATION & 18-SHIFT MATRIX IMPORTER
// ============================================================================
export function normalizeWeekdayToken(raw) {
  const up = stripAccentsUpper(raw);
  if (!up) return '';
  if (up.includes('CHỦ NHẬT') || up.includes('CHU NHAT') || /\bCN\b/.test(up)) return 'Chủ Nhật';
  if (up.includes('THỨ 2') || up.includes('THU 2') || up.includes('THỨ HAI') || up.includes('THU HAI') || /\bT2\b/.test(up)) return 'Thứ Hai';
  if (up.includes('THỨ 3') || up.includes('THU 3') || up.includes('THỨ BA') || up.includes('THU BA') || /\bT3\b/.test(up)) return 'Thứ Ba';
  if (up.includes('THỨ 4') || up.includes('THU 4') || up.includes('THỨ TƯ') || up.includes('THU TU') || /\bT4\b/.test(up)) return 'Thứ Tư';
  if (up.includes('THỨ 5') || up.includes('THU 5') || up.includes('THỨ NĂM') || up.includes('THU NAM') || /\bT5\b/.test(up)) return 'Thứ Năm';
  if (up.includes('THỨ 6') || up.includes('THU 6') || up.includes('THỨ SÁU') || up.includes('THU SAU') || /\bT6\b/.test(up)) return 'Thứ Sáu';
  if (up.includes('THỨ 7') || up.includes('THU 7') || up.includes('THỨ BẢY') || up.includes('THU BAY') || /\bT7\b/.test(up)) return 'Thứ Bảy';
  return String(raw || '').trim();
}

export function weekdayShortCode(weekday) {
  const norm = normalizeWeekdayToken(weekday);
  const map = {
    'Thứ Hai': 'T2',
    'Thứ Ba': 'T3',
    'Thứ Tư': 'T4',
    'Thứ Năm': 'T5',
    'Thứ Sáu': 'T6',
    'Thứ Bảy': 'T7',
    'Chủ Nhật': 'CN',
  };
  return map[norm] || norm;
}

export function normalizePeriodOfDay(raw) {
  const up = stripAccentsUpper(raw);
  if (up.includes('CHIỀU') || up.includes('CHIEU')) return 'Chiều';
  if (up.includes('TỐI') || up.includes('TOI')) return 'Tối';
  if (up.includes('SÁNG') || up.includes('SANG')) return 'Sáng';
  return 'Sáng';
}

export function canonicalShiftKey(weekday, periodOfDay) {
  const dCode = weekdayShortCode(weekday);
  const p = normalizePeriodOfDay(periodOfDay);
  if (!dCode || !p) return '';
  return `${dCode} - ${p}`;
}

export function parseShiftColumnLabel(raw) {
  const s = String(raw || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const up = stripAccentsUpper(s);
  let dayCode = '';
  if (/\bT2\b|THỨ\s*2|THU\s*2|THỨ\s*HAI|THU\s*HAI/.test(up)) dayCode = 'T2';
  else if (/\bT3\b|THỨ\s*3|THU\s*3|THỨ\s*BA|THU\s*BA/.test(up)) dayCode = 'T3';
  else if (/\bT4\b|THỨ\s*4|THU\s*4|THỨ\s*TƯ|THU\s*TU/.test(up)) dayCode = 'T4';
  else if (/\bT5\b|THỨ\s*5|THU\s*5|THỨ\s*NĂM|THU\s*NAM/.test(up)) dayCode = 'T5';
  else if (/\bT6\b|THỨ\s*6|THU\s*6|THỨ\s*SÁU|THU\s*SAU/.test(up)) dayCode = 'T6';
  else if (/\bT7\b|THỨ\s*7|THU\s*7|THỨ\s*BẢY|THU\s*BAY/.test(up)) dayCode = 'T7';
  else if (/\bCN\b|CHỦ\s*NHẬT|CHU\s*NHAT/.test(up)) dayCode = 'CN';

  let period = '';
  if (up.includes('SÁNG') || up.includes('SANG')) period = 'Sáng';
  else if (up.includes('CHIỀU') || up.includes('CHIEU')) period = 'Chiều';
  else if (up.includes('TỐI') || up.includes('TOI')) period = 'Tối';

  if (!dayCode || !period) return null;
  const weekdayMap = { T2: 'Thứ Hai', T3: 'Thứ Ba', T4: 'Thứ Tư', T5: 'Thứ Năm', T6: 'Thứ Sáu', T7: 'Thứ Bảy', CN: 'Chủ Nhật' };
  return {
    key: `${dayCode} - ${period}`,
    dayCode,
    weekday: weekdayMap[dayCode],
    periodOfDay: period,
    label: s,
  };
}

export function parseShiftMatrix2D(rows2D) {
  if (!rows2D || rows2D.length === 0) return null;
  let headerIdx = -1;
  let colName = -1;
  let colSubject = -1;
  let colCategory = -1;
  let colTotal = -1;
  let shiftCols = [];

  for (let r = 0; r < Math.min(20, rows2D.length); r++) {
    const row = rows2D[r];
    if (!row) continue;
    let cName = -1;
    let cSubj = -1;
    let cCat = -1;
    let cTotal = -1;
    const colsFound = [];

    row.forEach((cell, cIdx) => {
      const parsedCol = parseShiftColumnLabel(cell);
      if (parsedCol) {
        colsFound.push({ ...parsedCol, colIdx: cIdx });
        return;
      }
      const up = stripAccentsUpper(cell);
      if (!up) return;
      if (up.includes('HỌ VÀ TÊN') || up.includes('HO VA TEN') || up.includes('HỌ TÊN') || up === 'GIÁO VIÊN') {
        cName = cIdx;
      } else if (up === 'MÔN' || up === 'MON' || up.includes('MÔN DẠY')) {
        cSubj = cIdx;
      } else if (up.includes('PHÂN LOẠI') || up.includes('PHAN LOAI')) {
        cCat = cIdx;
      } else if (up.includes('TỔNG CA') || up.includes('TONG CA')) {
        cTotal = cIdx;
      }
    });

    if (cName >= 0 && colsFound.length >= 2) {
      headerIdx = r;
      colName = cName;
      colSubject = cSubj;
      colCategory = cCat;
      colTotal = cTotal;
      shiftCols = colsFound;
      break;
    }
  }

  if (headerIdx < 0) return null;

  const rows = [];
  for (let r = headerIdx + 1; r < rows2D.length; r++) {
    const row = rows2D[r];
    if (!row) continue;
    const rawFirst = String(row[0] ?? '').trim();
    const rawName = String(row[colName] ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
    const upFirst = stripAccentsUpper(rawFirst);
    const upName = stripAccentsUpper(rawName);
    if (
      upFirst.includes('SỐ GV') ||
      upFirst.includes('SO GV') ||
      upFirst.includes('TỔNG CỘNG') ||
      upFirst.includes('TONG CONG') ||
      upName.includes('TỔNG CỘNG')
    ) {
      break;
    }
    if (!rawName) continue;

    const periodsByCol = {};
    let totalShifts = 0;
    for (const sc of shiftCols) {
      const rawVal = row[sc.colIdx];
      if (rawVal === '' || rawVal === null || rawVal === undefined) continue;
      const num = Number(String(rawVal).replace(',', '.').trim());
      if (Number.isFinite(num) && num > 0) {
        periodsByCol[sc.key] = num;
        totalShifts++;
      }
    }
    const givenTotal = colTotal >= 0 ? Number(row[colTotal]) : NaN;
    rows.push({
      rowIdx: rows.length,
      stt: /^\d+$/.test(rawFirst) ? Number(rawFirst) : rows.length + 1,
      fullName: rawName,
      subject: colSubject >= 0 ? cleanSubjectLabel(row[colSubject]) : '',
      category: colCategory >= 0 ? normalizeCategory(row[colCategory]) : 'Thỉnh giảng',
      totalShifts: Number.isFinite(givenTotal) ? givenTotal : totalShifts,
      periodsByCol,
    });
  }

  return {
    columns: shiftCols.map(({ key, dayCode, weekday, periodOfDay, label }) => ({
      key,
      dayCode,
      weekday,
      periodOfDay,
      label: label || key,
    })),
    rows,
  };
}

export async function importShiftMatrixXlsx(arrayBuffer, filename = '') {
  const lower = filename.toLowerCase();
  let parsed = null;
  let sheetName = 'CSV';

  if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    const text = new TextDecoder('utf-8').decode(arrayBuffer);
    parsed = parseShiftMatrix2D(parseCsv2D(text));
  } else {
    const wb = await readXlsx(arrayBuffer);
    const ordered = [...wb.sheets].sort((a, b) => {
      const an = stripAccentsUpper(a.name).includes('MA TRẬN') || stripAccentsUpper(a.name).includes('MA TRAN') ? 0 : 1;
      const bn = stripAccentsUpper(b.name).includes('MA TRẬN') || stripAccentsUpper(b.name).includes('MA TRAN') ? 0 : 1;
      return an - bn;
    });
    for (const sh of ordered) {
      const res = parseShiftMatrix2D(sheetTo2D(sh));
      if (res) {
        parsed = res;
        sheetName = sh.name;
        break;
      }
    }
  }

  if (!parsed) {
    throw new Error(
      'Không nhận diện được cấu trúc Ma trận ca gác thi (cần cột "Họ và tên GV" và các cột ca dạng "T2 - Sáng", "T2 - Chiều"...).'
    );
  }

  return {
    id: nextId('mx'),
    name: `${sheetName} (${filename})`,
    filename,
    sheetName,
    columns: parsed.columns,
    rows: parsed.rows,
    importedAt: new Date().toISOString(),
  };
}

export function createCustomMatrixData(days = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7'], periods = ['Sáng', 'Chiều', 'Tối'], masterTeachers = [], name = 'Ma trận mới') {
  const weekdayMap = { T2: 'Thứ Hai', T3: 'Thứ Ba', T4: 'Thứ Tư', T5: 'Thứ Năm', T6: 'Thứ Sáu', T7: 'Thứ Bảy', CN: 'Chủ Nhật' };
  const columns = [];
  for (const d of days) {
    for (const p of periods) {
      columns.push({
        key: `${d} - ${p}`,
        dayCode: d,
        weekday: weekdayMap[d] || d,
        periodOfDay: p,
        label: `${d} - ${p}`,
      });
    }
  }
  const tgTeachers = masterTeachers.filter((t) => t.category === 'Thỉnh giảng');
  const sourceList = tgTeachers.length > 0 ? tgTeachers : masterTeachers;
  const rows = sourceList.map((t, i) => ({
    rowIdx: i,
    stt: i + 1,
    fullName: formatFullName(t.ho, t.ten),
    subject: t.subject,
    category: t.category,
    totalShifts: 0,
    periodsByCol: {},
  }));
  return {
    id: nextId('mx'),
    name,
    filename: `${name}.xlsx`,
    columns,
    rows,
    importedAt: new Date().toISOString(),
  };
}

export async function exportMatrixTemplateXlsx(matrixData) {
  const cols = matrixData?.columns || [];
  const dataRows = matrixData?.rows || [];
  const totalCols = 5 + cols.length;
  const lastCol = colIndexToLetters(totalCols);

  const headerCells = {
    1: { v: 'STT', s: 'th' },
    2: { v: 'Họ và tên GV', s: 'th' },
    3: { v: 'Môn', s: 'th' },
    4: { v: 'Phân loại GV', s: 'th' },
    5: { v: 'Tổng ca', s: 'th' },
  };
  cols.forEach((c, idx) => {
    headerCells[6 + idx] = { v: c.label || c.key, s: 'th' };
  });

  const rows = [
    { height: 24, cells: { 1: { v: 'MA TRẬN ĐỐI CHIẾU GIÁO VIÊN × CÁC CA GÁC THI (SỐ TIẾT DẠY TRONG TỪNG CA)', s: 'title' } } },
    { height: 18, cells: { 1: { v: 'Quy tắc nghiệp vụ: Giáo viên Thỉnh giảng chỉ được chọn khi 3 ≤ số tiết dạy trong ca ≤ 5.', s: 'note' } } },
    { height: 10, cells: {} },
    { height: 26, cells: headerCells },
  ];

  dataRows.forEach((r, rIdx) => {
    const rowNum = 5 + rIdx;
    const cells = {
      1: { v: rIdx + 1, s: 'tdCenter' },
      2: { v: r.fullName || '', s: 'tdLeft' },
      3: { v: r.subject || '', s: 'tdCenter' },
      4: { v: r.category || 'Thỉnh giảng', s: 'tdCenter' },
      5: { f: cols.length > 0 ? `COUNTIF(F${rowNum}:${lastCol}${rowNum},">0")` : '0', s: 'tdCenter' },
    };
    cols.forEach((c, cIdx) => {
      const v = r.periodsByCol?.[c.key];
      cells[6 + cIdx] = { v: v ? Number(v) : '', s: 'tdCenter' };
    });
    rows.push({ height: 21, cells });
  });

  return writeStyledXlsx({
    sheets: [
      {
        name: 'Ma trận GV x 18 Ca',
        cols: [
          { width: 6 },
          { width: 26 },
          { width: 14 },
          { width: 14 },
          { width: 9 },
          ...cols.map(() => ({ width: 12 })),
        ],
        rows,
        merges: [`A1:${lastCol}1`, `A2:${lastCol}2`],
        pageSetup: { orientation: 'landscape' },
        printTitles: '$1:$4',
      },
    ],
  });
}

// ============================================================================
// 2B. TEACHER LEAVE ROSTER (NGHỈ COI THI) IMPORTER, TEMPLATE & MATCHER
// ============================================================================
function normalizeDateToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const iso = s.match(/(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})/);
  if (iso) {
    return `${String(parseInt(iso[3], 10)).padStart(2, '0')}/${String(parseInt(iso[2], 10)).padStart(2, '0')}/${iso[1]}`;
  }
  const m = s.match(/(\d{1,2})[\/\-\.](\d{1,2})(?:[\/\-\.](\d{2,4}))?/);
  if (!m) return '';
  const d = String(parseInt(m[1], 10)).padStart(2, '0');
  const mo = String(parseInt(m[2], 10)).padStart(2, '0');
  const yr = m[3] ? (m[3].length === 2 ? `20${m[3]}` : m[3]) : '';
  return yr ? `${d}/${mo}/${yr}` : `${d}/${mo}`;
}

function parseLeaveHeaderCell(topText, subText = '') {
  const combined = `${topText || ''} ${subText || ''}`.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!combined) return null;
  const date = normalizeDateToken(combined);
  const parsed = parseShiftColumnLabel(combined);
  if (parsed) {
    const colKey = date ? `${date}|${parsed.periodOfDay}` : parsed.key;
    const label = date ? `${parsed.weekday} (${date}) - ${parsed.periodOfDay}` : `${parsed.weekday} - ${parsed.periodOfDay}`;
    return {
      colKey,
      key: parsed.key,
      date,
      weekday: parsed.weekday,
      periodOfDay: parsed.periodOfDay,
      label,
    };
  }
  // Support whole-day leave columns (weekday or date without Sáng/Chiều sub-header)
  const wd = normalizeWeekdayToken(combined);
  const wdCode = weekdayShortCode(wd);
  if (date || ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'].includes(wdCode)) {
    const colKey = date ? `${date}|ALL` : `${wdCode}|ALL`;
    const label = date ? `${wd || ''} (${date}) - Cả ngày`.trim() : `${wd} - Cả ngày`;
    return {
      colKey,
      key: `${wdCode} - ALL`,
      date,
      weekday: wd,
      periodOfDay: 'ALL',
      label,
    };
  }
  return null;
}

export function parseLeaveScheduleFromSheet(sheet) {
  const acc = buildMergedAccessor(sheet);
  let headerRow = -1;
  let colHo = -1;
  let colTen = -1;
  let colFull = -1;
  let colSubj = -1;
  let startShiftCol = -1;

  for (let r = 1; r <= Math.min(20, sheet.maxRow); r++) {
    let cHo = -1;
    let cTen = -1;
    let cFull = -1;
    let cSubj = -1;
    let firstShiftCol = -1;
    for (let c = 1; c <= Math.min(40, sheet.maxCol); c++) {
      const up = stripAccentsUpper(acc.getMerged(r, c));
      if (!up) continue;
      if (up === 'HỌ' || up === 'HO' || up.includes('HỌ ĐỆM') || up.includes('HO DEM')) cHo = c;
      else if (up === 'TÊN' || up === 'TEN') cTen = c;
      else if (up.includes('HỌ VÀ TÊN') || up.includes('HO VA TEN') || up.includes('HỌ TÊN') || up.includes('HO TEN')) cFull = c;
      else if (up === 'MÔN' || up === 'MON' || up.includes('MÔN DẠY') || up.includes('MON DAY')) cSubj = c;
      else if (firstShiftCol < 0 && (up.includes('THỨ') || up.includes('THU') || up.includes('CHỦ NHẬT') || up.includes('CHU NHAT') || /\bT[2-7]\b/.test(up) || /\bCN\b/.test(up))) {
        firstShiftCol = c;
      }
    }
    if ((cFull >= 0 || (cHo >= 0 && cTen >= 0)) && firstShiftCol >= 0) {
      headerRow = r;
      colHo = cHo;
      colTen = cTen;
      colFull = cFull;
      colSubj = cSubj;
      startShiftCol = firstShiftCol;
      break;
    }
  }

  if (headerRow < 0) return null;

  // Detect whether sub-header row holds Sáng/Chiều/Tối under merged weekday+date cells
  let hasSubHeader = false;
  if (headerRow + 1 <= sheet.maxRow) {
    for (let c = startShiftCol; c <= sheet.maxCol; c++) {
      const subUp = stripAccentsUpper(acc.getRaw(headerRow + 1, c));
      if (subUp === 'SÁNG' || subUp === 'SANG' || subUp === 'CHIỀU' || subUp === 'CHIEU' || subUp === 'TỐI' || subUp === 'TOI') {
        hasSubHeader = true;
        break;
      }
    }
  }

  const leaveCols = [];
  for (let c = startShiftCol; c <= sheet.maxCol; c++) {
    const topTxt = String(acc.getMerged(headerRow, c) || '').trim();
    const subTxt = hasSubHeader ? String(acc.getRaw(headerRow + 1, c) || '').trim() : '';
    const info = parseLeaveHeaderCell(topTxt, subTxt);
    if (info) {
      leaveCols.push({ ...info, colIdx: c });
    }
  }

  if (leaveCols.length === 0) return null;

  const dataStartRow = hasSubHeader ? headerRow + 2 : headerRow + 1;
  const rows = [];
  for (let r = dataStartRow; r <= sheet.maxRow; r++) {
    let ho = '';
    let ten = '';
    if (colHo >= 0 && colTen >= 0) {
      ho = String(acc.getRaw(r, colHo) || '').normalize('NFC').replace(/\s+/g, ' ').trim();
      ten = String(acc.getRaw(r, colTen) || '').normalize('NFC').replace(/\s+/g, ' ').trim().toUpperCase();
    } else if (colFull >= 0) {
      const sp = splitVietnameseName(acc.getRaw(r, colFull));
      ho = sp.ho;
      ten = sp.ten;
    }
    const fullName = formatFullName(ho, ten);
    if (!fullName) continue;
    const upCheck = stripAccentsUpper(fullName);
    if (upCheck.includes('TỔNG CỘNG') || upCheck.includes('TONG CONG') || upCheck.includes('LƯU Ý') || upCheck.includes('LUU Y')) break;

    const subject = colSubj >= 0 ? cleanSubjectLabel(acc.getRaw(r, colSubj)) : '';
    const leaveByCol = {};
    leaveCols.forEach((lc) => {
      const valUp = stripAccentsUpper(acc.getRaw(r, lc.colIdx));
      if (valUp === 'X' || valUp === '1' || valUp === 'NGHỈ' || valUp === 'NGHI' || valUp === 'CÓ' || valUp === 'CO') {
        leaveByCol[lc.colKey] = true;
      }
    });

    rows.push({
      rowIdx: rows.length,
      stt: rows.length + 1,
      ho,
      ten,
      fullName,
      subject,
      leaveByCol,
    });
  }

  return {
    columns: leaveCols.map(({ colKey, key, date, weekday, periodOfDay, label }) => ({
      colKey,
      key,
      date,
      weekday,
      periodOfDay,
      label,
    })),
    rows,
  };
}

export async function importLeaveScheduleXlsx(arrayBuffer, filename = '') {
  const lower = filename.toLowerCase();
  let parsed = null;
  let sheetName = 'Sheet1';

  if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    const text = new TextDecoder('utf-8').decode(arrayBuffer);
    const rows2D = parseCsv2D(text);
    // Construct lightweight merged-accessor compatible object
    const rowsMap = new Map();
    let maxCol = 0;
    rows2D.forEach((arr, rIdx) => {
      const rm = new Map();
      arr.forEach((val, cIdx) => rm.set(cIdx + 1, val));
      rowsMap.set(rIdx + 1, rm);
      maxCol = Math.max(maxCol, arr.length);
    });
    parsed = parseLeaveScheduleFromSheet({ maxRow: rows2D.length, maxCol, rowsMap, merges: [] });
  } else {
    const wb = await readXlsx(arrayBuffer);
    for (const sh of wb.sheets) {
      const res = parseLeaveScheduleFromSheet(sh);
      if (res) {
        parsed = res;
        sheetName = sh.name;
        break;
      }
    }
  }

  if (!parsed) {
    throw new Error(
      'Không nhận diện được cấu trúc Danh sách GV nghỉ coi thi (cần cột Họ/Tên + các cột Thứ/Ngày & Sáng/Chiều có đánh dấu "x").'
    );
  }

  return {
    id: nextId('lv'),
    name: `${sheetName} (${filename})`,
    filename,
    sheetName,
    columns: parsed.columns,
    rows: parsed.rows,
    importedAt: new Date().toISOString(),
  };
}

export async function exportLeaveTemplateXlsx() {
  const days = [
    'Thứ Hai (14/12/2026)',
    'Thứ Ba (15/12/2026)',
    'Thứ Tư (16/12/2026)',
    'Thứ Năm (17/12/2026)',
    'Thứ Sáu (18/12/2026)',
    'Thứ Bảy (19/12/2026)',
  ];
  const r3Cells = {
    1: { v: 'STT', s: 'th' },
    2: { v: 'Họ', s: 'th' },
    3: { v: 'Tên', s: 'th' },
    4: { v: 'Môn', s: 'th' },
  };
  const r4Cells = {};
  const merges = ['A3:A4', 'B3:B4', 'C3:C4', 'D3:D4'];
  days.forEach((d, idx) => {
    const c1 = 5 + idx * 2;
    const c2 = c1 + 1;
    r3Cells[c1] = { v: d, s: 'th' };
    r4Cells[c1] = { v: 'Sáng', s: 'th' };
    r4Cells[c2] = { v: 'Chiều', s: 'th' };
    merges.push(`${colIndexToLetters(c1)}3:${colIndexToLetters(c2)}3`);
  });

  const sampleRows = [
    [1, 'Nguyễn Văn', 'AN', 'Toán', 'x', 'x', '', '', '', '', '', '', '', '', '', ''],
    [2, 'Trần Thị', 'BÌNH', 'Ngữ văn', '', 'x', '', '', 'x', '', '', '', '', '', '', ''],
    [3, 'Lê Minh', 'CƯỜNG', 'Vật lí', '', '', '', '', '', '', '', '', '', '', '', ''],
  ];

  const rows = [
    { height: 24, cells: { 2: { v: 'DANH SÁCH GIÁO VIÊN NGHỈ COI THI (MẪU NHẬP LIỆU)', s: 'title' } } },
    { height: 18, cells: { 2: { v: '("x", giáo viên sẽ nghỉ không gác ca thi đó)', s: 'note' } } },
    { height: 22, cells: r3Cells },
    { height: 20, cells: r4Cells },
    ...sampleRows.map((arr) => {
      const cells = {};
      arr.forEach((v, idx) => {
        cells[idx + 1] = { v, s: idx === 1 || idx === 2 ? 'tdLeft' : 'tdCenter' };
      });
      return { height: 21, cells };
    }),
  ];

  return writeStyledXlsx({
    sheets: [
      {
        name: 'DS_GV_Nghi_Coi_Thi',
        cols: [
          { width: 6 },
          { width: 22 },
          { width: 12 },
          { width: 14 },
          ...Array.from({ length: 12 }, () => ({ width: 10 })),
        ],
        rows,
        merges,
        pageSetup: { orientation: 'landscape' },
        printTitles: '$1:$4',
      },
    ],
  });
}

function datesMatch(d1, d2) {
  if (!d1 || !d2) return false;
  if (d1 === d2) return true;
  // Allow DD/MM to match DD/MM/YYYY when either side omits the year
  const p1 = d1.split('/').slice(0, 2).join('/');
  const p2 = d2.split('/').slice(0, 2).join('/');
  return Boolean(p1 && p1 === p2 && (d1.split('/').length < 3 || d2.split('/').length < 3));
}

export function isTeacherOnLeaveForShift(teacherId, shift, leaveData = null, leaveMatchResult = null, options = {}) {
  if (!leaveData || !leaveMatchResult || !teacherId || !shift) return { onLeave: false };
  const hit = leaveMatchResult.byMasterId?.get(teacherId);
  if (!hit) return { onLeave: false };
  const leaveMap = hit.matrixRow?.leaveByCol || {};
  const shiftDate = normalizeDateToken(shift.date);
  const shiftWd = normalizeWeekdayToken(shift.weekday);
  const shiftPeriod = normalizePeriodOfDay(shift.periodOfDay);
  const shiftKey = canonicalShiftKey(shiftWd, shiftPeriod);
  const excludeWholeDay = Boolean(options.excludeWholeDay);

  // Determine whether leaveData's dates overlap with the exam's dates at all.
  // If ZERO leave column dates match ANY shift date (e.g. template week reused for a different exam week),
  // fall back to matching by weekday + period so leave marks are never silently dropped.
  let hasAnyDateOverlap = true;
  if (Array.isArray(options.allShifts) && options.allShifts.length > 0) {
    const shiftDates = options.allShifts.map((s) => normalizeDateToken(s.date)).filter(Boolean);
    const colDates = (leaveData.columns || []).map((c) => normalizeDateToken(c.date)).filter(Boolean);
    if (shiftDates.length > 0 && colDates.length > 0) {
      hasAnyDateOverlap = colDates.some((cd) => shiftDates.some((sd) => datesMatch(cd, sd)));
    }
  }

  for (const col of leaveData.columns || []) {
    if (!leaveMap[col.colKey]) continue;
    const colDate = normalizeDateToken(col.date);
    const colWd = normalizeWeekdayToken(col.weekday);
    const periodMatches = excludeWholeDay || col.periodOfDay === 'ALL' || col.periodOfDay === shiftPeriod;

    if (shiftDate && colDate && hasAnyDateOverlap) {
      if (datesMatch(colDate, shiftDate) && periodMatches) {
        return { onLeave: true, col };
      }
    } else if (excludeWholeDay || col.periodOfDay === 'ALL') {
      if (colWd && shiftWd && colWd === shiftWd) {
        return { onLeave: true, col };
      }
    } else if (col.key === shiftKey) {
      return { onLeave: true, col };
    }
  }
  return { onLeave: false };
}

// ============================================================================
// 3. TEACHER MATCHING BETWEEN MASTER ROSTER & MATRIX / LEAVE LIST
// ============================================================================
export function matchMatrixToMaster(matrixData, masterTeachers = [], manualOverrides = {}, allMasterTeachers = null) {
  const rows = matrixData?.rows || [];
  const masterById = new Map(masterTeachers.map((t) => [t.id, t]));
  const masterByName = new Map();
  const allMasterByName = new Map();

  masterTeachers.forEach((t) => {
    const key = normalizeViName(formatFullName(t.ho, t.ten));
    if (!masterByName.has(key)) masterByName.set(key, []);
    masterByName.get(key).push(t);
  });

  if (Array.isArray(allMasterTeachers)) {
    allMasterTeachers.forEach((t) => {
      const key = normalizeViName(formatFullName(t.ho, t.ten));
      if (!allMasterByName.has(key)) allMasterByName.set(key, []);
      allMasterByName.get(key).push(t);
    });
  }

  const matched = [];
  const ambiguous = [];
  const unmatched = [];
  const excludedBySelection = [];
  const byMasterId = new Map();

  const registerMatch = (mt, row, item) => {
    matched.push(item);
    const existing = byMasterId.get(mt.id);
    if (existing && row.leaveByCol) {
      // Merge leave marks if the same teacher appears in multiple rows of a leave roster
      existing.matrixRow = {
        ...existing.matrixRow,
        leaveByCol: {
          ...(existing.matrixRow?.leaveByCol || {}),
          ...(row.leaveByCol || {}),
        },
      };
    } else {
      byMasterId.set(mt.id, item);
    }
  };

  rows.forEach((row) => {
    const overrideId = manualOverrides[row.rowIdx];
    if (overrideId && masterById.has(overrideId)) {
      const mt = masterById.get(overrideId);
      registerMatch(mt, row, { matrixRow: row, masterTeacher: mt, matchType: 'manual' });
      return;
    }

    const nameKey = normalizeViName(row.fullName);
    const candidates = masterByName.get(nameKey) || [];

    if (candidates.length === 0) {
      if (Array.isArray(allMasterTeachers) && (allMasterByName.get(nameKey) || []).length > 0) {
        excludedBySelection.push({
          matrixRow: row,
          reason: 'Giáo viên không được tích chọn tham gia ở Bước 1',
        });
        return;
      }
      unmatched.push({
        matrixRow: row,
        reason: 'Không tìm thấy họ tên khớp trong Danh sách giáo viên đã chọn',
      });
      return;
    }

    if (candidates.length === 1) {
      const mt = candidates[0];
      const sameSubj = !row.subject || subjectsCompatible(row.subject, mt.subject);
      registerMatch(mt, row, {
        matrixRow: row,
        masterTeacher: mt,
        matchType: sameSubj ? 'exact' : 'name_subject_note',
        subjectDiff: !sameSubj,
      });
      return;
    }

    // Multiple teachers share the exact same name -> disambiguate strictly by subject
    const subjHits = candidates.filter((c) => row.subject && subjectsCompatible(row.subject, c.subject));
    if (subjHits.length === 1) {
      const mt = subjHits[0];
      registerMatch(mt, row, { matrixRow: row, masterTeacher: mt, matchType: 'disambiguated_by_subject' });
      return;
    }

    ambiguous.push({
      matrixRow: row,
      candidates,
      reason: `Có ${candidates.length} giáo viên trùng tên "${row.fullName}" trong danh sách đã chọn`,
    });
  });

  return {
    matched,
    ambiguous,
    unmatched,
    excludedBySelection,
    byMasterId,
    stats: {
      totalMatrixRows: rows.length,
      matchedCount: matched.length,
      ambiguousCount: ambiguous.length,
      unmatchedCount: unmatched.length,
      excludedCount: excludedBySelection.length,
    },
  };
}

// ============================================================================
// 4. 3-TIER SMART INVIGILATOR FILTER ENGINE
// ============================================================================
export const PRIORITY_TIER = {
  VP_NV: { code: 1, key: 'VP_NV', label: 'Nhóm 1: VP + Nhân viên' },
  BC: { code: 2, key: 'BC', label: 'Nhóm 2: Biên chế' },
  TG: { code: 3, key: 'TG', label: 'Nhóm 3: Thỉnh giảng (3–5 tiết)' },
};

export function runSmartFilter(
  shifts = [],
  masterTeachers = [],
  matrixData = null,
  matchResult = null,
  filterConfig = {},
  leaveData = null,
  leaveMatchResult = null
) {
  const proctorsPerRoom = Math.max(1, Number(filterConfig.proctorsPerRoom) || 2);
  const reserveCount = Math.max(0, Number(filterConfig.reserveCount) || 0);
  const extraCount = Math.max(0, Number(filterConfig.extraCount) || 0);
  const minTgPeriods = Number.isFinite(Number(filterConfig.minTgPeriods)) ? Number(filterConfig.minTgPeriods) : 3;
  const maxTgPeriods = Number.isFinite(Number(filterConfig.maxTgPeriods)) ? Number(filterConfig.maxTgPeriods) : 5;

  const confirmedShifts = shifts.filter((s) => s.confirmed);
  const match = matchResult || matchMatrixToMaster(matrixData, masterTeachers);
  const leaveMatch = leaveMatchResult || (leaveData ? matchMatrixToMaster(leaveData, masterTeachers) : null);
  const matrixColSet = new Set((matrixData?.columns || []).map((c) => c.key));

  const perShift = {};
  let totalShortage = 0;

  confirmedShifts.forEach((sess) => {
    const shiftKey = canonicalShiftKey(sess.weekday, sess.periodOfDay);
    const hasMatrixCol = Boolean(matrixData && matrixColSet.has(shiftKey));
    const roomList = Array.isArray(sess.roomList) && sess.roomList.length > 0
      ? sess.roomList
      : Array.from({ length: Math.max(1, Number(sess.roomCount) || 1) }, (_, i) => `P${i + 1}`);
    const roomCount = roomList.length;

    const group1 = []; // VP + Nhân viên
    const group2 = []; // Biên chế
    const group3 = []; // Thỉnh giảng 3-5 tiết
    const eligibleAll = [];
    const eligibleForRooms = []; // excludes VP / GS default roles
    const ineligible = [];
    let onLeaveCount = 0;

    masterTeachers.forEach((t) => {
      // Priority 0: Exclude teachers registered on leave (Nghỉ coi thi) for this shift
      const leaveCheck = isTeacherOnLeaveForShift(t.id, sess, leaveData, leaveMatch, {
        allShifts: confirmedShifts,
        excludeWholeDay: Boolean(filterConfig.leaveExcludeWholeDay),
      });
      if (leaveCheck.onLeave) {
        onLeaveCount++;
        const tierCode =
          t.role === 'VP' || t.category === 'Nhân viên'
            ? PRIORITY_TIER.VP_NV.code
            : t.category === 'Biên chế'
            ? PRIORITY_TIER.BC.code
            : PRIORITY_TIER.TG.code;
        ineligible.push({
          teacherId: t.id,
          code: t.code,
          teacher: t,
          tier: tierCode,
          tierKey: t.role === 'VP' || t.category === 'Nhân viên' ? 'VP_NV' : t.category === 'Biên chế' ? 'BC' : 'TG',
          onLeave: true,
          periods: null,
          reason: `Nghỉ coi thi ca ${leaveCheck.col?.label || shiftKey} (theo DS GV nghỉ)`,
        });
        return;
      }

      const isTier1 = t.role === 'VP' || t.category === 'Nhân viên';
      if (isTier1) {
        const entry = {
          teacherId: t.id,
          code: t.code,
          teacher: t,
          tier: PRIORITY_TIER.VP_NV.code,
          tierKey: PRIORITY_TIER.VP_NV.key,
          tierLabel: PRIORITY_TIER.VP_NV.label,
          periods: null,
          reason: t.role === 'VP' ? 'Vai trò VP (ưu tiên không kiểm tra 3–5 tiết)' : 'Nhân viên (ưu tiên không kiểm tra 3–5 tiết)',
        };
        group1.push(entry);
        eligibleAll.push(entry);
        if (t.role !== 'VP' && t.role !== 'GS') eligibleForRooms.push(entry);
        return;
      }

      if (t.category === 'Biên chế') {
        const entry = {
          teacherId: t.id,
          code: t.code,
          teacher: t,
          tier: PRIORITY_TIER.BC.code,
          tierKey: PRIORITY_TIER.BC.key,
          tierLabel: PRIORITY_TIER.BC.label,
          periods: null,
          reason: t.role === 'GS' ? 'Biên chế (Giám sát)' : 'Giáo viên Biên chế (không kiểm tra 3–5 tiết)',
        };
        group2.push(entry);
        eligibleAll.push(entry);
        if (t.role !== 'GS' && t.role !== 'VP') eligibleForRooms.push(entry);
        return;
      }

      // Nhóm 3: Thỉnh giảng — MUST strictly satisfy minTgPeriods <= periods <= maxTgPeriods
      const mHit = match.byMasterId.get(t.id);
      if (!matrixData) {
        ineligible.push({
          teacherId: t.id,
          code: t.code,
          teacher: t,
          tier: PRIORITY_TIER.TG.code,
          tierKey: PRIORITY_TIER.TG.key,
          periods: 0,
          reason: 'Chưa tải Ma trận ca gác thi',
        });
        return;
      }
      if (!mHit) {
        ineligible.push({
          teacherId: t.id,
          code: t.code,
          teacher: t,
          tier: PRIORITY_TIER.TG.code,
          tierKey: PRIORITY_TIER.TG.key,
          periods: 0,
          reason: 'Chưa khớp tên trong file Ma trận ca gác thi',
        });
        return;
      }
      if (!hasMatrixCol) {
        ineligible.push({
          teacherId: t.id,
          code: t.code,
          teacher: t,
          tier: PRIORITY_TIER.TG.code,
          tierKey: PRIORITY_TIER.TG.key,
          periods: 0,
          reason: `Ma trận không có cột ca "${shiftKey}"`,
        });
        return;
      }

      const rawPeriods = mHit.matrixRow.periodsByCol?.[shiftKey];
      const periods = Number(rawPeriods) || 0;
      if (periods >= minTgPeriods && periods <= maxTgPeriods) {
        const entry = {
          teacherId: t.id,
          code: t.code,
          teacher: t,
          tier: PRIORITY_TIER.TG.code,
          tierKey: PRIORITY_TIER.TG.key,
          tierLabel: PRIORITY_TIER.TG.label,
          periods,
          reason: `Có ${periods} tiết dạy trong ca ${shiftKey} (đạt ${minTgPeriods}–${maxTgPeriods} tiết)`,
        };
        group3.push(entry);
        eligibleAll.push(entry);
        if (t.role !== 'GS' && t.role !== 'VP') eligibleForRooms.push(entry);
      } else {
        let reason = '';
        if (periods <= 0) reason = `Không có tiết dạy ca ${shiftKey}`;
        else if (periods < minTgPeriods) reason = `Chỉ có ${periods} tiết (< ${minTgPeriods} tiết tối thiểu)`;
        else reason = `Có ${periods} tiết (> ${maxTgPeriods} tiết tối đa)`;
        ineligible.push({
          teacherId: t.id,
          code: t.code,
          teacher: t,
          tier: PRIORITY_TIER.TG.code,
          tierKey: PRIORITY_TIER.TG.key,
          periods,
          reason,
        });
      }
    });

    const requiredForRooms = roomCount * proctorsPerRoom;
    const totalRequired = requiredForRooms + reserveCount + extraCount;
    const shortage = Math.max(0, totalRequired - eligibleForRooms.length);
    totalShortage += shortage;

    const suggestions = [];
    if (shortage > 0) {
      const vpCount = group1.filter((e) => e.teacher.role === 'VP').length;
      if (vpCount > 0) {
        suggestions.push(`Điều động tạm ${Math.min(shortage, vpCount)} nhân sự trực VP tham gia coi phòng thi.`);
      }
      if (!matrixData) {
        suggestions.push('Tải Ma trận ca gác thi (18 ca) để kích hoạt nguồn giáo viên Thỉnh giảng (3–5 tiết).');
      } else if (!hasMatrixCol) {
        suggestions.push(`Kiểm tra lại Thứ/Buổi của ca thi ("${shiftKey}") so với tiêu đề cột ma trận.`);
      }
      suggestions.push('Giảm số lượng dự phòng/bổ sung hoặc huy động thêm giáo viên Biên chế nếu vẫn thiếu (hệ thống không tự xếp GV ngoài điều kiện 3–5 tiết).');
    }

    perShift[sess.id] = {
      shiftId: sess.id,
      shiftKey,
      hasMatrixCol,
      roomCount,
      roomList,
      requiredForRooms,
      reserveCount,
      extraCount,
      totalRequired,
      group1,
      group2,
      group3,
      eligibleAll,
      eligibleForRooms,
      ineligible,
      onLeaveCount,
      eligibleIds: eligibleAll.map((e) => e.teacherId),
      eligibleRoomIds: eligibleForRooms.map((e) => e.teacherId),
      shortage,
      surplus: Math.max(0, eligibleForRooms.length - totalRequired),
      suggestions,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    config: { proctorsPerRoom, reserveCount, extraCount, minTgPeriods, maxTgPeriods },
    shiftCount: confirmedShifts.length,
    totalShortage,
    perShift,
  };
}

// ============================================================================
// 5. INTELLIGENT ROOM & RESERVE PROPOSER (Strictly Eligible Teachers Only)
// ============================================================================
function createRng(seed) {
  let s = (seed >>> 0) || 123456789;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function getSessionGroupMeta(sess) {
  const normDate = normalizeDateToken(sess?.date);
  const normWd = normalizeWeekdayToken(sess?.weekday);
  const normPeriod = normalizePeriodOfDay(sess?.periodOfDay);
  const key = `${normDate || weekdayShortCode(normWd) || sess?.id || ''}|${normPeriod}`;
  const label = `${normWd || ''}${normDate ? ` (${normDate})` : ''} - ${normPeriod}`.trim();
  return { key, label };
}

export function proposeSmartAssignment(
  shifts = [],
  filterResult = null,
  masterTeachers = [],
  filterConfig = {},
  seed = 1001,
  leaveData = null,
  leaveMatchResult = null
) {
  if (!filterResult || !filterResult.perShift) {
    throw new Error('Cần chạy Lọc Giám thị Thông minh trước khi đề xuất phân công.');
  }
  const rng = createRng(seed);
  const proctorsPerRoom = Math.max(1, Number(filterConfig.proctorsPerRoom) || 2);
  const reserveCount = Math.max(0, Number(filterConfig.reserveCount) || 0);
  const confirmedShifts = shifts.filter((s) => s.confirmed && filterResult.perShift[s.id]);
  const leaveMatch = leaveMatchResult || (leaveData ? matchMatrixToMaster(leaveData, masterTeachers) : null);
  const leaveOpts = {
    allShifts: confirmedShifts,
    excludeWholeDay: Boolean(filterConfig.leaveExcludeWholeDay),
  };
  const isOnLeaveFor = (tId, sess) =>
    Boolean(leaveData && leaveMatch && isTeacherOnLeaveForShift(tId, sess, leaveData, leaveMatch, leaveOpts).onLeave);

  // Group shifts by Exam Session ("Buổi thi": same Date/Weekday + Sáng/Chiều/Tối).
  // Mandatory business rule: any proctor chosen for a session MUST proctor ALL subjects in that session,
  // and priority strictly favors Nhóm 1 (VP+NV) -> Nhóm 2 (Biên chế) -> Nhóm 3 (Thỉnh giảng).
  const sessionGroups = [];
  const groupByKey = new Map();
  confirmedShifts.forEach((sess) => {
    const meta = getSessionGroupMeta(sess);
    if (!groupByKey.has(meta.key)) {
      const grp = { key: meta.key, label: meta.label, shifts: [] };
      groupByKey.set(meta.key, grp);
      sessionGroups.push(grp);
    }
    groupByKey.get(meta.key).shifts.push(sess);
  });

  // Track workload per SESSION (buổi thi), plus room visits & pair visits across all shifts
  const sessionsAssignedByTeacher = new Map(masterTeachers.map((t) => [t.id, 0]));
  const roomVisitsByTeacher = new Set(); // `${tId}|${roomName}`
  const pairVisits = new Set(); // `${minId}|${maxId}`
  const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  const isAllowedRoom = (teacher, roomName) => {
    if (!teacher.healthLimited) return true;
    if (!Array.isArray(teacher.allowedRoomNames) || teacher.allowedRoomNames.length === 0) return true;
    return matchesRoomQuery(roomName, teacher.allowedRoomNames.join(','));
  };

  const assignmentShifts = {};

  sessionGroups.forEach((grp) => {
    const grpShifts = grp.shifts;
    const maxRoomSlots = Math.max(
      0,
      ...grpShifts.map((s) => (filterResult.perShift[s.id]?.roomList?.length || 0) * proctorsPerRoom)
    );

    // Intersection of eligible room proctors across ALL subjects in this session
    // (hard-excluding anyone marked on leave in ANY subject of this session)
    const perShiftEligibleMaps = grpShifts.map((s) => {
      const m = new Map();
      (filterResult.perShift[s.id]?.eligibleForRooms || []).forEach((e) => {
        if (!isOnLeaveFor(e.teacherId, s)) m.set(e.teacherId, e);
      });
      return m;
    });

    const fullSessionCandidates = [];
    perShiftEligibleMaps[0].forEach((entry, tId) => {
      if (perShiftEligibleMaps.every((m) => m.has(tId)) && !grpShifts.some((s) => isOnLeaveFor(tId, s))) {
        fullSessionCandidates.push({
          ...entry,
          jitter: rng() * 0.25,
        });
      }
    });

    // STRICT PRIORITY ORDER:
    // 1. Tier (1: VP+NV coi phòng -> 2: Biên chế -> 3: Thỉnh giảng)
    // 2. Fewer sessions ("buổi") already assigned across earlier days
    // 3. Deterministic jitter
    fullSessionCandidates.sort(
      (a, b) =>
        a.tier - b.tier ||
        (sessionsAssignedByTeacher.get(a.teacherId) || 0) - (sessionsAssignedByTeacher.get(b.teacherId) || 0) ||
        a.jitter - b.jitter
    );

    // Unified roster locked for the ENTIRE session (buổi thi)
    const sessionCoreRoster = fullSessionCandidates.slice(0, maxRoomSlots);
    const sessionCoreIds = new Set(sessionCoreRoster.map((e) => e.teacherId));
    const sessionReserves = fullSessionCandidates
      .filter((e) => !sessionCoreIds.has(e.teacherId))
      .slice(0, reserveCount)
      .map((e) => e.teacherId);

    const workedInThisSession = new Set();

    grpShifts.forEach((sess) => {
      const fShift = filterResult.perShift[sess.id];
      const roomList = fShift.roomList || [];
      const neededSlots = roomList.length * proctorsPerRoom;
      const examSubjKeys = new Set(parseExamSubjects(sess.subject));

      const vpIds = fShift.group1
        .filter((e) => e.teacher.role === 'VP' && !isOnLeaveFor(e.teacherId, sess))
        .map((e) => e.teacherId);
      const gsIds = [...fShift.group1, ...fShift.group2]
        .filter((e) => e.teacher.role === 'GS' && !isOnLeaveFor(e.teacherId, sess))
        .map((e) => e.teacherId);

      // Build exact roster for this subject starting from the session's unified core roster
      const subjectRoster = sessionCoreRoster.filter((e) => !isOnLeaveFor(e.teacherId, sess)).slice(0, neededSlots);
      const rosterIds = new Set(subjectRoster.map((e) => e.teacherId));

      // Fallback only if fullSessionCandidates had fewer people than neededSlots
      if (subjectRoster.length < neededSlots) {
        const extras = [...(fShift.eligibleForRooms || [])]
          .filter((e) => !rosterIds.has(e.teacherId) && !isOnLeaveFor(e.teacherId, sess))
          .map((e) => ({ ...e, jitter: rng() * 0.25 }))
          .sort(
            (a, b) =>
              a.tier - b.tier ||
              (sessionsAssignedByTeacher.get(a.teacherId) || 0) - (sessionsAssignedByTeacher.get(b.teacherId) || 0) ||
              a.jitter - b.jitter
          );
        for (const ex of extras) {
          if (subjectRoster.length >= neededSlots) break;
          subjectRoster.push(ex);
          rosterIds.add(ex.teacherId);
        }
      }

      const roomsAssign = {};
      roomList.forEach((r) => {
        roomsAssign[r] = Array(proctorsPerRoom).fill(null);
      });
      const placedInShift = new Set();
      const masterById = new Map(masterTeachers.map((t) => [t.id, t]));

      const isBcOrNvEntry = (entry) =>
        entry.tier === PRIORITY_TIER.VP_NV.code ||
        entry.tier === PRIORITY_TIER.BC.code ||
        entry.teacher?.category === 'Biên chế' ||
        entry.teacher?.category === 'Nhân viên';

      const isWeakEntry = (entry) =>
        Boolean(
          entry.teacher?.healthLimited &&
            Array.isArray(entry.teacher?.allowedRoomNames) &&
            entry.teacher.allowedRoomNames.length > 0
        );

      const isOwnSubjEntry = (entry) => {
        const ts = normalizeSubject(entry.teacher?.subject);
        return Boolean(ts && examSubjKeys.has(ts));
      };

      const placeEntryInSlot = (entry, sIdx, extraPenaltyFn = null, roomFilterFn = null) => {
        if (placedInShift.has(entry.teacherId)) return false;
        if (sIdx < 0 || sIdx >= proctorsPerRoom) return false;
        const t = entry.teacher;
        const tSubj = normalizeSubject(t.subject);
        let bestRoom = null;
        let bestScore = Infinity;

        for (const rmName of roomList) {
          const slots = roomsAssign[rmName];
          if (slots[sIdx]) continue;
          if (roomFilterFn && !roomFilterFn(rmName, slots)) continue;
          let score = 0;
          if (t.healthLimited && !isAllowedRoom(t, rmName)) score += 5000;
          if (roomVisitsByTeacher.has(`${t.id}|${rmName}`)) score += 450;
          const partners = slots.filter(Boolean);
          for (const pId of partners) {
            if (pairVisits.has(pairKey(t.id, pId))) score += 450;
            const pObj = masterById.get(pId);
            const pSubj = pObj ? normalizeSubject(pObj.subject) : '';
            if (tSubj && pSubj && tSubj === pSubj) score += 60;
          }
          if (extraPenaltyFn) score += extraPenaltyFn(rmName);
          score += rng() * 0.2;

          if (score < bestScore) {
            bestScore = score;
            bestRoom = rmName;
          }
        }

        if (bestRoom !== null) {
          const partners = roomsAssign[bestRoom].filter(Boolean);
          roomsAssign[bestRoom][sIdx] = entry.teacherId;
          placedInShift.add(entry.teacherId);
          workedInThisSession.add(entry.teacherId);
          roomVisitsByTeacher.add(`${entry.teacherId}|${bestRoom}`);
          for (const pId of partners) {
            pairVisits.add(pairKey(entry.teacherId, pId));
          }
          return true;
        }
        return false;
      };

      const placeEntryBySlotPriority = (entry, slotOrder, extraPenaltyFn = null) => {
        for (const sIdx of slotOrder) {
          if (placeEntryInSlot(entry, sIdx, extraPenaltyFn)) return true;
        }
        return false;
      };

      // Mandatory GT1 / GT2 pairing structure:
      // 1. Fill ALL GT1 (slot 0) strictly with Biên chế / Nhân viên first.
      // 2. If Biên chế / Nhân viên still has surplus after all GT1 are full, push surplus to GT2 (slot 1 -> slot 2+).
      // 3. Place Thỉnh giảng into GT2 (slot 1) first; only fill remaining GT1 (slot 0) if Biên chế / Nhân viên < roomCount.
      const subJitter = new Map(subjectRoster.map((e) => [e.teacherId, rng()]));
      const bcNvEntries = subjectRoster.filter(isBcOrNvEntry);
      const tgEntries = subjectRoster.filter((e) => !isBcOrNvEntry(e));

      // Phase 1: GT1 (slot 0) strictly from Biên chế / Nhân viên
      // Weak-health BC/NV first (locks their allowed rooms), then non-own-subject (so own-subject BC/NV naturally overflow to GT2 if surplus)
      bcNvEntries.sort(
        (a, b) =>
          (isWeakEntry(a) ? 0 : 1) - (isWeakEntry(b) ? 0 : 1) ||
          (isOwnSubjEntry(a) ? 1 : 0) - (isOwnSubjEntry(b) ? 1 : 0) ||
          (subJitter.get(a.teacherId) || 0) - (subJitter.get(b.teacherId) || 0)
      );
      bcNvEntries.forEach((e) => placeEntryInSlot(e, 0));

      // Phase 2: Surplus Biên chế / Nhân viên -> GT2 (slot 1), then slot 2+
      const surplusBcNv = bcNvEntries.filter((e) => !placedInShift.has(e.teacherId));
      if (surplusBcNv.length > 0 && proctorsPerRoom >= 2) {
        const weakTgList = tgEntries.filter(isWeakEntry);
        const surplusSlotOrder = [...Array.from({ length: proctorsPerRoom - 1 }, (_, i) => i + 1), 0];
        surplusBcNv.sort(
          (a, b) =>
            (isWeakEntry(a) ? 0 : 1) - (isWeakEntry(b) ? 0 : 1) ||
            (subJitter.get(a.teacherId) || 0) - (subJitter.get(b.teacherId) || 0)
        );
        const avoidWeakTgRoom = (rmName) => {
          if (weakTgList.length === 0) return 0;
          const needed = weakTgList.some((wt) => isAllowedRoom(wt.teacher, rmName));
          return needed ? 2500 : 0;
        };
        surplusBcNv.forEach((e) => placeEntryBySlotPriority(e, surplusSlotOrder, isWeakEntry(e) ? null : avoidWeakTgRoom));
      } else if (surplusBcNv.length > 0) {
        surplusBcNv.forEach((e) => placeEntryInSlot(e, 0));
      }

      // Phase 3: Thỉnh giảng
      // 3a. Pair into GT2 (slot 1) of rooms that ALREADY have a GT1 (BC/NV) first -> clean GT1: BC/NV + GT2: TG pairing.
      // 3b. If BC/NV < roomCount and rooms still lack GT1, fill GT1 (slot 0) next so no room has GT2 without GT1,
      //     then fill any remaining GT2 (slot 1) and slot 2+.
      const tgFallbackOrder =
        proctorsPerRoom >= 2
          ? [0, 1, ...Array.from({ length: proctorsPerRoom - 2 }, (_, i) => i + 2)]
          : [0];
      tgEntries.sort(
        (a, b) =>
          (isWeakEntry(a) ? 0 : 1) - (isWeakEntry(b) ? 0 : 1) ||
          (isOwnSubjEntry(a) ? 0 : 1) - (isOwnSubjEntry(b) ? 0 : 1) ||
          (subJitter.get(a.teacherId) || 0) - (subJitter.get(b.teacherId) || 0)
      );
      tgEntries.forEach((e) => {
        if (proctorsPerRoom >= 2 && placeEntryInSlot(e, 1, null, (_rm, slots) => Boolean(slots[0]))) {
          return;
        }
        placeEntryBySlotPriority(e, tgFallbackOrder);
      });

      const shiftReserves = sessionReserves.filter((id) => !placedInShift.has(id));
      shiftReserves.forEach((id) => workedInThisSession.add(id));

      assignmentShifts[sess.id] = {
        rooms: roomsAssign,
        reserves: shiftReserves,
        vp: vpIds,
        gs: gsIds,
        notes: {},
      };
    });

    // Count 1 session ("buổi thi") per teacher who participated in this session
    workedInThisSession.forEach((tId) => {
      sessionsAssignedByTeacher.set(tId, (sessionsAssignedByTeacher.get(tId) || 0) + 1);
    });
  });

  return {
    generatedAt: new Date().toISOString(),
    seed,
    shifts: assignmentShifts,
  };
}

// ============================================================================
// 6. 7-RULE CONFLICT AUDITOR & DASHBOARD METRICS (Sections 5.2 & 7)
// ============================================================================
export function auditSmartAssignment(
  shifts = [],
  assignment = null,
  filterResult = null,
  masterTeachers = [],
  filterConfig = {},
  leaveData = null,
  leaveMatchResult = null
) {
  const proctorsPerRoom = Math.max(1, Number(filterConfig.proctorsPerRoom) || 2);
  const reserveCount = Math.max(0, Number(filterConfig.reserveCount) || 0);
  const extraCount = Math.max(0, Number(filterConfig.extraCount) || 0);
  const masterMap = new Map(masterTeachers.map((t) => [t.id, t]));
  const confirmedShifts = shifts.filter((s) => s.confirmed);
  const leaveMatch = leaveMatchResult || (leaveData ? matchMatrixToMaster(leaveData, masterTeachers) : null);
  const leaveOpts = {
    allShifts: confirmedShifts,
    excludeWholeDay: Boolean(filterConfig.leaveExcludeWholeDay),
  };

  const duplicateInShift = [];
  const twoRoomsSameShift = [];
  const notInMaster = [];
  const ineligibleAssigned = [];
  const understaffedRooms = [];
  const shortageShifts = [];
  const weakHealthViolations = [];

  const teacherStats = new Map();
  masterTeachers.forEach((t) => {
    const tierKey = t.role === 'VP' || t.category === 'Nhân viên'
      ? 'VP_NV'
      : t.category === 'Biên chế'
      ? 'BC'
      : 'TG';
    teacherStats.set(t.id, {
      teacherId: t.id,
      code: t.code,
      teacher: t,
      tierKey,
      roomShifts: 0,
      reserveShifts: 0,
      vpGsShifts: 0,
      totalShifts: 0,
      details: [], // { shiftId, shiftLabel, roomName, role }
    });
  });

  const allReservesSet = new Set();
  const categoryShiftCounts = { VP_NV: 0, BC: 0, TG: 0 };
  let totalRoomsAcrossShifts = 0;
  let totalRequiredProctors = 0;
  let totalAssignedProctors = 0;
  const distinctDays = new Set();

  confirmedShifts.forEach((sess) => {
    if (sess.date || sess.weekday) {
      distinctDays.add(`${sess.date || ''}|${sess.weekday || ''}`);
    }
    const fShift = filterResult?.perShift?.[sess.id];
    const eligibleSet = new Set(fShift?.eligibleIds || []);
    const sAssign = assignment?.shifts?.[sess.id] || { rooms: {}, reserves: [], vp: [], gs: [], notes: {} };
    const roomList = Array.isArray(sess.roomList) && sess.roomList.length > 0
      ? sess.roomList
      : Object.keys(sAssign.rooms || {});

    totalRoomsAcrossShifts += roomList.length;
    totalRequiredProctors += roomList.length * proctorsPerRoom + reserveCount + extraCount;

    const shiftLabel = `${sess.weekday} ${sess.periodOfDay}${sess.date ? ` (${sess.date})` : ''} - ${sess.subject}`;
    const occurrencesInShift = new Map(); // teacherId -> [{ place, isRoom, roomName }]

    const recordTeacherUsage = (tId, place, isRoom, roomName, roleLabel) => {
      if (!tId) return;
      const mt = masterMap.get(tId);
      if (!mt) {
        notInMaster.push({ shiftId: sess.id, shiftLabel, teacherId: tId, place });
        return;
      }
      const directLeave = leaveData && leaveMatch ? isTeacherOnLeaveForShift(tId, sess, leaveData, leaveMatch, leaveOpts) : { onLeave: false };
      if (directLeave.onLeave) {
        ineligibleAssigned.push({
          shiftId: sess.id,
          shiftLabel,
          teacherId: tId,
          teacherName: formatFullName(mt.ho, mt.ten),
          place,
          onLeave: true,
          reason: `Nghỉ coi thi ca ${directLeave.col?.label || shiftLabel} (theo DS GV nghỉ)`,
        });
      } else if (fShift && !eligibleSet.has(tId)) {
        const inelItem = (fShift.ineligible || []).find((x) => x.teacherId === tId);
        ineligibleAssigned.push({
          shiftId: sess.id,
          shiftLabel,
          teacherId: tId,
          teacherName: formatFullName(mt.ho, mt.ten),
          place,
          reason: inelItem?.reason || 'Không đủ điều kiện lọc trong ca này',
        });
      }
      if (!occurrencesInShift.has(tId)) occurrencesInShift.set(tId, []);
      occurrencesInShift.get(tId).push({ place, isRoom, roomName });

      const st = teacherStats.get(tId);
      if (st) {
        if (roleLabel === 'Phòng thi') st.roomShifts++;
        else if (roleLabel === 'Dự phòng') st.reserveShifts++;
        else st.vpGsShifts++;
        st.totalShifts++;
        st.details.push({ shiftId: sess.id, shiftLabel, roomName: roomName || roleLabel, role: roleLabel });
        categoryShiftCounts[st.tierKey] = (categoryShiftCounts[st.tierKey] || 0) + 1;
      }
    };

    roomList.forEach((rmName) => {
      const assignedIds = (sAssign.rooms?.[rmName] || []).filter(Boolean);
      totalAssignedProctors += assignedIds.length;
      if (assignedIds.length < proctorsPerRoom) {
        understaffedRooms.push({
          shiftId: sess.id,
          shiftLabel,
          roomName: rmName,
          assigned: assignedIds.length,
          required: proctorsPerRoom,
        });
      }
      assignedIds.forEach((tId, slotIdx) => {
        const mt = masterMap.get(tId);
        recordTeacherUsage(tId, `${rmName} (GT${slotIdx + 1})`, true, rmName, 'Phòng thi');
        if (mt && mt.healthLimited && Array.isArray(mt.allowedRoomNames) && mt.allowedRoomNames.length > 0) {
          if (!matchesRoomQuery(rmName, mt.allowedRoomNames.join(','))) {
            weakHealthViolations.push({
              shiftId: sess.id,
              shiftLabel,
              roomName: rmName,
              teacherId: tId,
              teacherName: formatFullName(mt.ho, mt.ten),
              preferredRooms: mt.allowedRoomNames.join(', '),
            });
          }
        }
      });
    });

    (sAssign.reserves || []).filter(Boolean).forEach((tId) => {
      allReservesSet.add(tId);
      totalAssignedProctors += 1;
      recordTeacherUsage(tId, 'Dự phòng', false, 'Dự phòng', 'Dự phòng');
    });

    (sAssign.vp || []).filter(Boolean).forEach((tId) => {
      recordTeacherUsage(tId, 'Trực VP', false, 'VP', 'VP');
    });

    (sAssign.gs || []).filter(Boolean).forEach((tId) => {
      recordTeacherUsage(tId, 'Giám sát', false, 'GS', 'GS');
    });

    // Check duplicates & 2 rooms same shift
    occurrencesInShift.forEach((places, tId) => {
      const mt = masterMap.get(tId);
      const tName = mt ? formatFullName(mt.ho, mt.ten) : tId;
      if (places.length > 1) {
        duplicateInShift.push({
          shiftId: sess.id,
          shiftLabel,
          teacherId: tId,
          teacherName: tName,
          places: places.map((p) => p.place),
        });
      }
      const roomPlaces = places.filter((p) => p.isRoom);
      const uniqueRooms = new Set(roomPlaces.map((p) => p.roomName));
      if (uniqueRooms.size >= 2) {
        twoRoomsSameShift.push({
          shiftId: sess.id,
          shiftLabel,
          teacherId: tId,
          teacherName: tName,
          rooms: Array.from(uniqueRooms),
        });
      }
    });

    if (fShift && fShift.shortage > 0) {
      shortageShifts.push({
        shiftId: sess.id,
        shiftLabel,
        required: fShift.totalRequired,
        eligibleCount: fShift.eligibleForRooms.length,
        shortage: fShift.shortage,
      });
    }
  });

  const workloadList = Array.from(teacherStats.values()).sort(
    (a, b) => b.totalShifts - a.totalShifts || a.teacher.ten.localeCompare(b.teacher.ten, 'vi')
  );
  const unassignedTeachers = workloadList.filter((w) => w.totalShifts === 0);

  // Check mandatory full-session coverage: within a multi-subject session ("Buổi thi"),
  // any room proctor assigned to that session should proctor ALL subjects in that session.
  const partialSessionDuty = [];
  const auditSessionGroups = new Map();
  confirmedShifts.forEach((sess) => {
    const meta = getSessionGroupMeta(sess);
    if (!auditSessionGroups.has(meta.key)) {
      auditSessionGroups.set(meta.key, { label: meta.label, shifts: [] });
    }
    auditSessionGroups.get(meta.key).shifts.push(sess);
  });
  auditSessionGroups.forEach((grp) => {
    if (grp.shifts.length < 2) return;
    const teacherCounts = new Map();
    grp.shifts.forEach((sess) => {
      const sa = assignment?.shifts?.[sess.id];
      if (!sa) return;
      const inRooms = new Set();
      Object.values(sa.rooms || {}).forEach((arr) => {
        (arr || []).filter(Boolean).forEach((tId) => inRooms.add(tId));
      });
      inRooms.forEach((tId) => {
        teacherCounts.set(tId, (teacherCounts.get(tId) || 0) + 1);
      });
    });
    teacherCounts.forEach((cnt, tId) => {
      if (cnt > 0 && cnt < grp.shifts.length) {
        const mt = masterMap.get(tId);
        partialSessionDuty.push({
          sessionLabel: grp.label,
          teacherId: tId,
          teacherName: mt ? formatFullName(mt.ho, mt.ten) : tId,
          assignedSubjects: cnt,
          totalSubjects: grp.shifts.length,
        });
      }
    });
  });

  // Dashboard 12 metrics (Section 7)
  const vpNvCount = masterTeachers.filter((t) => t.role === 'VP' || t.category === 'Nhân viên').length;
  const bienCheCount = masterTeachers.filter((t) => !(t.role === 'VP' || t.category === 'Nhân viên') && t.category === 'Biên chế').length;
  const thinhGiangCount = masterTeachers.filter((t) => !(t.role === 'VP' || t.category === 'Nhân viên') && t.category === 'Thỉnh giảng').length;

  const missingCount = Math.max(0, totalRequiredProctors - totalAssignedProctors);

  const kpis = {
    totalMasterTeachers: masterTeachers.length,
    vpNvCount,
    bienCheCount,
    thinhGiangCount,
    totalExamDays: distinctDays.size,
    totalShifts: confirmedShifts.length,
    totalRooms: totalRoomsAcrossShifts,
    totalRequiredProctors,
    totalAssignedProctors,
    missingProctors: missingCount,
    reserveTeachersCount: allReservesSet.size,
    unassignedTeachersCount: unassignedTeachers.length,
  };

  return {
    warnings: {
      duplicateInShift,
      twoRoomsSameShift,
      notInMaster,
      ineligibleAssigned,
      understaffedRooms,
      shortageShifts,
      weakHealthViolations,
      partialSessionDuty,
    },
    hasWarnings:
      duplicateInShift.length > 0 ||
      twoRoomsSameShift.length > 0 ||
      notInMaster.length > 0 ||
      ineligibleAssigned.length > 0 ||
      understaffedRooms.length > 0 ||
      shortageShifts.length > 0 ||
      weakHealthViolations.length > 0 ||
      partialSessionDuty.length > 0,
    totalWarningCount:
      duplicateInShift.length +
      twoRoomsSameShift.length +
      notInMaster.length +
      ineligibleAssigned.length +
      understaffedRooms.length +
      shortageShifts.length +
      weakHealthViolations.length +
      partialSessionDuty.length,
    kpis,
    categoryShiftCounts,
    workloadList,
    unassignedTeachers,
  };
}

export function compareAssignmentPlans(planA, planB, shifts = [], masterTeachers = []) {
  const tMap = new Map(masterTeachers.map((t) => [t.id, t]));
  const nameOf = (id) => {
    const t = tMap.get(id);
    return t ? formatFullName(t.ho, t.ten) : '—';
  };
  const diffs = [];
  shifts
    .filter((s) => s.confirmed)
    .forEach((sess) => {
      const aShift = planA?.assignment?.shifts?.[sess.id] || { rooms: {}, reserves: [] };
      const bShift = planB?.assignment?.shifts?.[sess.id] || { rooms: {}, reserves: [] };
      const allRooms = new Set([...Object.keys(aShift.rooms || {}), ...Object.keys(bShift.rooms || {})]);
      Array.from(allRooms)
        .sort(compareRoomNames)
        .forEach((rm) => {
          const listA = aShift.rooms?.[rm] || [];
          const listB = bShift.rooms?.[rm] || [];
          const maxLen = Math.max(listA.length, listB.length);
          for (let i = 0; i < maxLen; i++) {
            const idA = listA[i] || null;
            const idB = listB[i] || null;
            if (idA !== idB) {
              diffs.push({
                shiftLabel: `${sess.weekday} ${sess.periodOfDay} - ${sess.subject}`,
                place: `${rm} (GT${i + 1})`,
                valueA: nameOf(idA),
                valueB: nameOf(idB),
              });
            }
          }
        });

      const resA = (aShift.reserves || []).map(nameOf).join(', ') || '—';
      const resB = (bShift.reserves || []).map(nameOf).join(', ') || '—';
      if (resA !== resB) {
        diffs.push({
          shiftLabel: `${sess.weekday} ${sess.periodOfDay} - ${sess.subject}`,
          place: 'Danh sách Dự phòng',
          valueA: resA,
          valueB: resB,
        });
      }
    });

  return {
    planAName: planA?.name || 'Phương án A',
    planBName: planB?.name || 'Phương án B',
    diffCount: diffs.length,
    diffs,
  };
}
