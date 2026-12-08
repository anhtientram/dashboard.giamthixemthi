// js/importers.js
// Smart Excel/CSV/PDF/Text importers for teacher rosters, schedules, and room statistics.

import {
  cleanSubjectLabel,
  compareRoomNames,
  formatFullName,
  normalizeCategory,
  normalizeRole,
  splitVietnameseName,
  stripAccentsUpper,
} from './subjects.js';
import {
  buildMergedAccessor,
  excelSerialToDateStr,
  readXlsx,
  writeStyledXlsx,
} from './zip-xlsx.js';

let _uidCounter = 1;
export function nextId(prefix = 'id') {
  _uidCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${_uidCounter}`;
}

function parseCsvText(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const sep = lines[0].includes('\t') ? '\t' : lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',';

  const parseLine = (line) => {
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
  };

  return lines.map(parseLine);
}

export function parseExcludedSpec(excludedSpec = '13') {
  return new Set(
    String(excludedSpec || '')
      .split(/[,;\s]+/)
      .map((s) => stripAccentsUpper(s).replace(/^PHÒNG\s*|^PHONG\s*/i, ''))
      .filter(Boolean)
  );
}

export function matchesRoomQuery(roomName, queryText) {
  const tokens = String(queryText || '')
    .split(/[,;\n\s]+/)
    .map((s) => stripAccentsUpper(s).replace(/^PHÒNG\s*|^PHONG\s*/i, ''))
    .filter(Boolean);
  if (tokens.length === 0) return false;

  const normRoom = stripAccentsUpper(roomName).replace(/^PHÒNG\s*|^PHONG\s*/i, '').trim();
  const numMatch = normRoom.match(/^P?(\d+)$/);
  const roomNum = numMatch ? numMatch[1] : null;

  return tokens.some((tok) => {
    if (tok === normRoom) return true;
    if (roomNum && (tok === roomNum || tok === `P${roomNum}`)) return true;
    return false;
  });
}

function defaultRoomsForCount(count, councilHint = '', excludedSpec = '13') {
  const n = Math.max(1, Number(count) || 1);
  const rooms = [];
  const upper = stripAccentsUpper(councilHint);
  const isCS2 = upper.includes('CS2') || (upper.includes('HS') && !upper.includes('CS1'));
  const isEvening = upper.includes('10D') || upper.includes('11D') || upper.includes('12D');
  const excluded = parseExcludedSpec(excludedSpec);

  const isExcludedNum = (num) => excluded.has(String(num)) || excluded.has(`P${num}`);

  if (isEvening && !upper.includes('12D')) {
    let pNum = 5;
    while (rooms.length < n) {
      if (!isExcludedNum(pNum)) {
        rooms.push({ id: nextId('rm'), name: `P${pNum}`, studentCount: 28, zone: 'Tầng trệt' });
      }
      pNum++;
    }
    return rooms;
  }
  if (upper.includes('12D')) {
    let pNum = 1;
    while (rooms.length < n) {
      if (!isExcludedNum(pNum)) {
        rooms.push({ id: nextId('rm'), name: `P${pNum}`, studentCount: 28, zone: 'Tầng trệt' });
      }
      pNum++;
    }
    return rooms;
  }
  if (isCS2) {
    let pNum = 1;
    while (rooms.length < n) {
      if (!isExcludedNum(pNum)) {
        rooms.push({
          id: nextId('rm'),
          name: `P${pNum}`,
          studentCount: 28,
          zone: pNum <= 4 ? 'Tầng trệt' : '',
        });
      }
      pNum++;
    }
    return rooms;
  }
  // Standard daytime CS1: P1..P12, skip excluded (e.g. P13), P14..
  let pNum = 1;
  while (rooms.length < n) {
    if (!isExcludedNum(pNum)) {
      rooms.push({
        id: nextId('rm'),
        name: `P${pNum}`,
        studentCount: pNum <= 2 ? 30 : 28,
        zone: pNum <= 6 ? 'Tầng trệt' : '',
      });
    }
    pNum++;
  }
  return rooms;
}

/**
 * Checks if a worksheet matches the school's "DS GIÁM THỊ COI THI" matrix format.
 */
function detectMatrixSheet(sheet) {
  const acc = buildMergedAccessor(sheet);
  for (let r = 1; r <= Math.min(20, sheet.maxRow); r++) {
    let colHo = 0;
    let colTen = 0;
    let colMon = 0;
    let colNgay = 0;
    let colGhiChu = 0;
    let isMasterRosterHeader = false;
    for (let c = 1; c <= Math.min(30, sheet.maxCol); c++) {
      const val = stripAccentsUpper(acc.getMerged(r, c));
      if (!val) continue;
      if (val === 'HỌ' || val === 'HO') colHo = c;
      else if (val === 'TÊN' || val === 'TEN') colTen = c;
      else if (val === 'MÔN' || val === 'MON' || val === 'MÔN DẠY') colMon = c;
      else if (val.includes('NGÀY COI') || val.includes('NGAY COI')) colNgay = c;
      else if (val === 'GHI' || val === 'GHI CHÚ' || val === 'GHI CHU') colGhiChu = c;
      else if (
        val.includes('VAI TRÒ') ||
        val.includes('VAI TRO') ||
        val.includes('SỨC KHOẺ') ||
        val.includes('SUC KHOE') ||
        val.includes('PHÒNG ƯU TIÊN') ||
        val.includes('PHONG UU TIEN') ||
        val.includes('PHÂN LOẠI') ||
        val.includes('PHAN LOAI')
      ) {
        isMasterRosterHeader = true;
      }
    }
    if (isMasterRosterHeader) continue;
    if (colHo && colTen && colMon && colNgay > colMon) {
      return { headerRow: r, colHo, colTen, colMon, colNgay, colGhiChu, acc };
    }
  }
  return null;
}

function parseMatrixSheet(sheet, detection, excludedSpec = '13') {
  const { headerRow, colHo, colTen, colMon, colGhiChu, acc } = detection;
  const maxCol = Math.min(sheet.maxCol, colGhiChu ? colGhiChu - 1 : sheet.maxCol);

  // Extract metadata from top rows
  let orgLine1 = '';
  let orgLine2 = '';
  let orgLine3 = '';
  let examTitle = '';
  let subtitle = '';
  let schoolYear = '';
  let decisionText = '';
  let sessionTimeInfo = '* BUỔI SÁNG: (Bắt đầu từ: 7g00)';
  let arrivalNote = '- Giám thị có mặt tại hội đồng thi đúng giờ quy định';

  for (let r = 1; r <= Math.min(3, headerRow - 1); r++) {
    const valA = String(acc.getRaw(r, 1) || '').trim();
    const upA = stripAccentsUpper(valA);
    if (valA && !upA.includes('CỘNG HOÀ') && !upA.includes('ĐỘC LẬP')) {
      if (r === 1) orgLine1 = valA;
      else if (r === 2) orgLine2 = valA;
      else if (r === 3) orgLine3 = valA;
    }
  }

  for (let r = 1; r < headerRow; r++) {
    for (let c = 1; c <= maxCol; c++) {
      const txt = String(acc.getRaw(r, c) || '').trim();
      if (!txt) continue;
      const up = stripAccentsUpper(txt);
      if (up.includes('DANH SÁCH GIÁM THỊ') || up.includes('DANH SACH GIAM THI')) {
        examTitle = txt;
      } else if (up.includes('KHỐI') || up.includes('LỚP') || up.includes('NĂM HỌC')) {
        subtitle = txt;
        const ym = txt.match(/NĂM HỌC\s*[:\-]?\s*(.+)$/i);
        if (ym) schoolYear = ym[1].trim();
      } else if (up.includes('QUYẾT ĐỊNH') || up.includes('ĐÍNH KÈM')) {
        decisionText = txt;
      }
    }
  }

  // Locate start of data rows and end of table (TỔNG CỘNG)
  let dataStartRow = headerRow + 1;
  let totalRowStart = sheet.maxRow + 1;
  let headerEndRow = headerRow;

  for (let r = headerRow + 1; r <= sheet.maxRow; r++) {
    const colA = String(acc.getRaw(r, 1) || '').trim();
    const colB = String(acc.getRaw(r, colHo) || '').trim();
    const colC = String(acc.getRaw(r, colTen) || '').trim();
    const upA = stripAccentsUpper(colA);
    const upB = stripAccentsUpper(colB);

    if (upA.startsWith('*') || upA.includes('BUỔI') || upA.includes('BUOI')) {
      sessionTimeInfo = colA;
      headerEndRow = Math.max(headerEndRow, r - 1);
      dataStartRow = r + 1;
      continue;
    }
    if (upA.includes('TỔNG CỘNG') || upA.includes('TONG CONG')) {
      totalRowStart = r;
      break;
    }
    if (/^\d+$/.test(colA) && (colB || colC)) {
      if (dataStartRow === headerRow + 1) {
        headerEndRow = r - 1;
        dataStartRow = r;
      }
    }
    if (upB.includes('LƯU Ý') || upB.includes('LUU Y')) {
      if (totalRowStart > sheet.maxRow) totalRowStart = r;
      break;
    }
  }

  // Extract arrival note at bottom
  for (let r = totalRowStart; r <= sheet.maxRow; r++) {
    for (let c = 1; c <= 4; c++) {
      const val = String(acc.getRaw(r, c) || '').trim();
      if (val && (stripAccentsUpper(val).includes('CÓ MẶT') || stripAccentsUpper(val).includes('CO MAT'))) {
        arrivalNote = val;
      }
    }
  }

  // Detect columns for sessions: from colMon + 1 up to maxCol
  const startSessCol = colMon + 1;
  let endSessCol = maxCol;
  for (let c = startSessCol; c <= sheet.maxCol; c++) {
    const up = stripAccentsUpper(acc.getMerged(headerRow, c));
    if (up.includes('GHI')) {
      endSessCol = c - 1;
      break;
    }
  }

  // Inspect header rows between headerRow+1 and headerEndRow
  const rawCols = [];
  for (let c = startSessCol; c <= endSessCol; c++) {
    let weekday = '';
    let dateStr = '';
    let campus = '';
    let subject = '';
    let duration = '';
    let hasDuration = false;

    for (let r = headerRow + 1; r <= headerEndRow; r++) {
      const v = acc.getMerged(r, c);
      if (v === '' || v === null || v === undefined) continue;
      const sv = String(v).trim();
      const up = stripAccentsUpper(sv);

      if (up.startsWith('THỨ') || up.startsWith('THU ') || up === 'CHỦ NHẬT') {
        weekday = sv;
      } else if (/^\d{5}$/.test(sv) && Number(sv) > 30000) {
        dateStr = excelSerialToDateStr(Number(sv));
      } else if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(sv)) {
        dateStr = sv;
      } else if (/^CS\d/i.test(sv) || up.includes('CS1') || up.includes('CS2')) {
        campus = sv;
      } else if (/^\d{2,3}\s*['’pP]/.test(sv) || up.includes('PHÚT')) {
        duration = sv;
        hasDuration = true;
      } else if (up === 'DẠY' || up === 'DAY') {
        // ignore header continuation from D12:D13
      } else {
        subject = subject ? `${subject} (${sv})` : sv;
      }
    }

    if (!subject && !dateStr && !weekday) continue;
    rawCols.push({
      col: c,
      weekday,
      dateStr,
      campus: campus || 'CHUNG',
      subject: subject || `Buổi ${rawCols.length + 1}`,
      duration: duration || (hasDuration ? duration : ''),
    });
  }

  // Detect room count per column from TỔNG CỘNG -> "Phòng thi" row
  const roomCountsByCol = new Map();
  for (let r = totalRowStart; r <= Math.min(totalRowStart + 5, sheet.maxRow); r++) {
    const label = stripAccentsUpper(
      `${acc.getRaw(r, 1)} ${acc.getRaw(r, 2)} ${acc.getRaw(r, 3)} ${acc.getRaw(r, 4)}`
    );
    if (label.includes('PHÒNG THI') || label.includes('PHONG THI')) {
      for (const sc of rawCols) {
        const cnt = Number(acc.getRaw(r, sc.col));
        if (Number.isFinite(cnt) && cnt > 0) {
          roomCountsByCol.set(sc.col, cnt);
        }
      }
    }
  }

  // Read teachers & duty values across dataStartRow .. totalRowStart-1
  const teachers = [];
  const dutyByColAndTeacher = new Map(); // col -> Map(teacherId -> 'x'|'VP'|'GS'|'')
  for (const sc of rawCols) dutyByColAndTeacher.set(sc.col, new Map());

  for (let r = dataStartRow; r < totalRowStart; r++) {
    const sttVal = String(acc.getRaw(r, 1) || '').trim();
    const ho = String(acc.getRaw(r, colHo) || '').replace(/\s+/g, ' ').trim();
    const ten = String(acc.getRaw(r, colTen) || '').replace(/\s+/g, ' ').trim();
    const subj = cleanSubjectLabel(acc.getRaw(r, colMon));
    if (!ho && !ten) continue;
    if (stripAccentsUpper(sttVal).includes('TỔNG')) break;

    const teacher = {
      id: nextId('gv'),
      ho,
      ten: ten.toUpperCase(),
      subject: subj || 'Khác',
      healthLimited: false,
      allowedRooms: [],
      note: colGhiChu ? String(acc.getRaw(r, colGhiChu) || '').trim() : '',
    };
    teachers.push(teacher);

    for (const sc of rawCols) {
      const mInfo = acc.getMergeInfo(r, sc.col);
      let rawCell = String(acc.getRaw(r, sc.col) || '').trim();
      let mergedCell = String(acc.getMerged(r, sc.col) || '').trim();
      const up = stripAccentsUpper(mergedCell || rawCell);

      let mark = '';
      if (up === 'X') {
        mark = 'x';
      } else if (up === 'VP') {
        mark = 'VP';
      } else if (up.includes('GIÁM SÁT') || up.includes('GIAM SAT')) {
        mark = 'GS';
      } else if (mInfo && mInfo.c1 > mInfo.c0 && up.length > 3) {
        mark = 'GS';
      }
      dutyByColAndTeacher.get(sc.col).set(teacher.id, mark);
    }
  }

  // Group columns by campus (e.g. if sheet has both CS1-TT and CS2-HS, create separate councils!)
  const campuses = [];
  const campusMap = new Map();
  for (const sc of rawCols) {
    if (!campusMap.has(sc.campus)) {
      campusMap.set(sc.campus, []);
      campuses.push(sc.campus);
    }
    campusMap.get(sc.campus).push(sc);
  }

  const councils = [];
  for (const camp of campuses) {
    const campCols = campusMap.get(camp);
    const maxRooms = Math.max(
      1,
      ...campCols.map((sc) => roomCountsByCol.get(sc.col) || 0),
      // fallback estimate from x count / 2
      ...campCols.map((sc) => {
        let xCnt = 0;
        for (const v of dutyByColAndTeacher.get(sc.col).values()) if (v === 'x') xCnt++;
        return Math.max(1, Math.min(xCnt, Math.ceil(xCnt / 2)));
      })
    );

    const councilLabel =
      camp === 'CHUNG' ? sheet.name : `${sheet.name} (${camp})`;
    const rooms = defaultRoomsForCount(maxRooms, `${sheet.name} ${camp}`, excludedSpec);

    // Filter teachers who actually participate in at least one session of this campus (or include all if single campus)
    const activeTeacherIds = new Set();
    if (campuses.length > 1) {
      for (const t of teachers) {
        const hasAny = campCols.some((sc) => {
          const mk = dutyByColAndTeacher.get(sc.col).get(t.id);
          return mk === 'x' || mk === 'VP' || mk === 'GS';
        });
        if (hasAny) activeTeacherIds.add(t.id);
      }
    } else {
      teachers.forEach((t) => activeTeacherIds.add(t.id));
    }

    const councilTeachers = teachers
      .filter((t) => activeTeacherIds.has(t.id))
      .map((t) => ({ ...t }));

    const sessions = campCols.map((sc, idx) => {
      const rCnt = roomCountsByCol.get(sc.col) || maxRooms;
      return {
        id: nextId('buoi'),
        code: `T${idx + 1}`,
        weekday: sc.weekday,
        date: sc.dateStr,
        subject: sc.subject,
        duration: sc.duration || "45'",
        roomIds: rooms.slice(0, rCnt).map((rm) => rm.id),
      };
    });

    const dutyMatrix = {};
    for (const t of councilTeachers) {
      dutyMatrix[t.id] = {};
      campCols.forEach((sc, idx) => {
        const sessId = sessions[idx].id;
        dutyMatrix[t.id][sessId] = dutyByColAndTeacher.get(sc.col).get(t.id) || '';
      });
    }

    councils.push({
      id: nextId('hd'),
      name: councilLabel,
      cohortTitle:
        camp === 'CHUNG'
          ? subtitle || sheet.name
          : `${subtitle || sheet.name} — ${camp}`,
      examTitle: examTitle || 'DANH SÁCH GIÁM THỊ COI THI',
      schoolYear: schoolYear || '2026 - 2027',
      decisionText:
        decisionText ||
        '(đính kèm quyết định của Giám đốc TT.GDNN-GDTX Quận 12)',
      sessionTimeInfo,
      arrivalNote,
      teachers: councilTeachers,
      rooms,
      sessions,
      dutyMatrix,
      pins: {},
      schedule: null,
    });
  }

  const orgHeader =
    orgLine1 || orgLine2 || orgLine3
      ? { orgLine1, orgLine2, orgLine3 }
      : null;

  return { teachers, councils, orgHeader };
}

/**
 * Parses a simple tabular teacher roster (.xlsx sheet or CSV rows).
 */
function parseSimpleRosterRows(rows2D, sheetName = 'Hội đồng thi') {
  if (!rows2D || rows2D.length === 0) return null;

  let headerIdx = -1;
  let colMap = {};

  for (let r = 0; r < Math.min(15, rows2D.length); r++) {
    const row = rows2D[r];
    if (!row) continue;
    const found = {};
    row.forEach((cell, cIdx) => {
      const up = stripAccentsUpper(cell);
      if (!up) return;
      if (up === 'HỌ' || up === 'HO' || up.includes('HỌ ĐỆM') || up.includes('HO DEM')) found.ho = cIdx;
      else if (up === 'TÊN' || up === 'TEN') found.ten = cIdx;
      else if (up.includes('HỌ VÀ TÊN') || up.includes('HO VA TEN') || up.includes('HỌ TÊN') || up.includes('GIÁO VIÊN')) found.fullName = cIdx;
      else if (up.includes('MÔN') || up.includes('MON') || up.includes('TỔ') || up.includes('CHUYÊN MÔN')) found.subject = cIdx;
      else if (up.includes('VAI TRÒ') || up.includes('CHỨC VỤ') || up.includes('NHIỆM VỤ')) found.role = cIdx;
      else if (up.includes('SỨC KHOẺ') || up.includes('SUC KHOE') || up.includes('YẾU')) found.health = cIdx;
      else if (up.includes('PHÒNG ƯU TIÊN') || up.includes('PHONG UU TIEN')) found.allowedRooms = cIdx;
      else if (up.includes('GHI CHÚ') || up.includes('GHI CHU')) found.note = cIdx;
      else if (up.includes('PHÂN LOẠI') || up.includes('PHAN LOAI')) found.category = cIdx;
    });
    if ((found.fullName !== undefined || (found.ho !== undefined && found.ten !== undefined)) && Object.keys(found).length >= 2) {
      headerIdx = r;
      colMap = found;
      break;
    }
  }

  if (headerIdx < 0) return null;

  const teachers = [];
  for (let r = headerIdx + 1; r < rows2D.length; r++) {
    const row = rows2D[r];
    if (!row) continue;
    let ho = '';
    let ten = '';
    if (colMap.ho !== undefined && colMap.ten !== undefined) {
      ho = String(row[colMap.ho] || '').replace(/\s+/g, ' ').trim();
      ten = String(row[colMap.ten] || '').replace(/\s+/g, ' ').trim().toUpperCase();
    } else if (colMap.fullName !== undefined) {
      const split = splitVietnameseName(row[colMap.fullName]);
      ho = split.ho;
      ten = split.ten;
    }
    if (!ho && !ten) continue;
    const upCheck = stripAccentsUpper(`${ho} ${ten}`);
    if (upCheck.includes('TỔNG CỘNG') || upCheck.includes('TONG CONG')) break;

    const subject = colMap.subject !== undefined ? cleanSubjectLabel(row[colMap.subject]) : 'Khác';
    const roleRaw = colMap.role !== undefined ? stripAccentsUpper(row[colMap.role]) : '';
    const role = normalizeRole(roleRaw);
    const categoryRaw = colMap.category !== undefined ? String(row[colMap.category] || '').trim() : '';
    const category = normalizeCategory(categoryRaw || (roleRaw.includes('NV') ? 'Nhân viên' : 'Biên chế'));
    const healthRaw = colMap.health !== undefined ? stripAccentsUpper(row[colMap.health]) : '';
    const healthLimited =
      healthRaw === 'X' ||
      healthRaw === '1' ||
      healthRaw === 'CÓ' ||
      healthRaw === 'CO' ||
      healthRaw === 'TRUE' ||
      healthRaw.includes('YẾU');

    const allowedRoomsStr = colMap.allowedRooms !== undefined ? String(row[colMap.allowedRooms] || '') : '';
    const allowedRooms = allowedRoomsStr
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const note = colMap.note !== undefined ? String(row[colMap.note] || '').trim() : '';

    teachers.push({
      id: nextId('gv'),
      ho,
      ten,
      subject: subject || 'Khác',
      role,
      category,
      defaultDuty: role === 'VP' ? 'VP' : role === 'GS' ? 'GS' : 'x',
      healthLimited,
      allowedRooms,
      allowedRoomNames: [...allowedRooms],
      note,
    });
  }

  if (teachers.length === 0) return null;
  return { teachers, sheetName };
}

/**
 * Main entry for uploading an Excel (.xlsx) or CSV (.csv) teacher roster.
 */
export async function importTeacherWorkbook(arrayBuffer, filename = '', options = {}) {
  const excludedSpec = options.excludedRoomNumbers ?? '13';
  const lower = filename.toLowerCase();
  if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    const text = new TextDecoder('utf-8').decode(arrayBuffer);
    const rows2D = parseCsvText(text);
    const parsed = parseSimpleRosterRows(rows2D, filename.replace(/\.[^.]+$/, ''));
    if (!parsed) {
      throw new Error('Không nhận diện được cột Họ/Tên hoặc Họ và tên trong file CSV.');
    }
    return { mode: 'simple', teachers: parsed.teachers, councils: [] };
  }

  const wb = await readXlsx(arrayBuffer);
  const allCouncils = [];
  const masterMap = new Map(); // normalized fullname + subject -> teacher

  const addMasterTeacher = (t) => {
    const key = stripAccentsUpper(`${t.ho} ${t.ten}|${t.subject}`);
    if (!masterMap.has(key)) {
      masterMap.set(key, { ...t });
    }
  };

  let detectedOrgHeader = null;
  for (const sheet of wb.sheets) {
    const matrixDet = detectMatrixSheet(sheet);
    if (matrixDet) {
      const parsed = parseMatrixSheet(sheet, matrixDet, excludedSpec);
      if (!detectedOrgHeader && parsed.orgHeader) {
        detectedOrgHeader = parsed.orgHeader;
      }
      parsed.teachers.forEach(addMasterTeacher);
      allCouncils.push(...parsed.councils);
    }
  }

  if (allCouncils.length > 0) {
    return {
      mode: 'matrix',
      teachers: Array.from(masterMap.values()),
      councils: allCouncils,
      orgHeader: detectedOrgHeader,
    };
  }

  // Fallback: try simple list across sheets
  for (const sheet of wb.sheets) {
    const rows2D = [];
    for (let r = 1; r <= sheet.maxRow; r++) {
      const arr = [];
      const rowMap = sheet.rowsMap.get(r);
      for (let c = 1; c <= sheet.maxCol; c++) {
        arr.push(rowMap ? rowMap.get(c) ?? '' : '');
      }
      rows2D.push(arr);
    }
    const parsed = parseSimpleRosterRows(rows2D, sheet.name);
    if (parsed) {
      return {
        mode: 'simple',
        teachers: parsed.teachers,
        councils: [],
      };
    }
  }

  throw new Error(
    'Không nhận diện được cấu trúc danh sách giáo viên trong file Excel. Vui lòng kiểm tra có cột "Họ", "Tên" (hoặc "Họ và tên") và "Môn dạy".'
  );
}

/**
 * Generates a clean blank Excel template for school teacher rosters.
 */
export async function generateBlankTeacherTemplateXlsx() {
  const sampleRows = [
    [1, 'Nguyễn Văn', 'AN', 'Toán', 'GT', '', '', '', 'Biên chế'],
    [2, 'Trần Thị', 'BÌNH', 'Văn', 'GT', '', '', '', 'Thỉnh giảng'],
    [3, 'Lê Hoàng', 'CƯỜNG', 'Lý', 'GT', 'x', 'P1, P2, P3, P4', 'Sức khoẻ yếu - tầng trệt', 'Biên chế'],
    [4, 'Phạm Minh', 'DUNG', 'Học vụ', 'VP', '', '', 'Trực văn phòng', 'Nhân viên'],
  ];

  const rows = [
    {
      height: 24,
      cells: {
        1: { v: 'DANH SÁCH GIÁO VIÊN TOÀN TRƯỜNG (MẪU NHẬP LIỆU)', s: 'title' },
      },
    },
    {
      height: 18,
      cells: {
        1: { v: 'Ghi chú: Cột "Vai trò" điền GT, VP hoặc GS. Cột "Phân loại" điền Biên chế, Nhân viên hoặc Thỉnh giảng. Cột "Sức khoẻ yếu" đánh dấu x nếu cần ưu tiên phòng tầng trệt.', s: 'note' },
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
    ...sampleRows.map((r) => ({
      height: 21,
      cells: {
        1: { v: r[0], s: 'tdCenter' },
        2: { v: r[1], s: 'tdLeft' },
        3: { v: r[2], s: 'tdLeft' },
        4: { v: r[3], s: 'tdCenter' },
        5: { v: r[4], s: 'tdCenter' },
        6: { v: r[5], s: 'tdCenter' },
        7: { v: r[6], s: 'tdCenter' },
        8: { v: r[7], s: 'tdLeft' },
        9: { v: r[8], s: 'tdCenter' },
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
          { width: 22 },
          { width: 26 },
          { width: 15 },
        ],
        rows,
        merges: ['A1:I1', 'A2:I2'],
        pageSetup: { orientation: 'landscape' },
      },
    ],
  });
}

// ============================================================================
// ROOM IMPORTERS (Text/Paste, Excel/CSV, PDF Thống kê KTTT)
// ============================================================================
export function parseRoomsFromText(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const rooms = [];
  for (const line of lines) {
    // Support: "P1\t30", "10 P1 30", "Phòng 1, 28, Tầng trệt", "CN1 28"
    const tokens = line.split(/[\t,;]+/).map((s) => s.trim()).filter(Boolean);
    let roomName = '';
    let studentCount = 28;
    let zone = '';

    if (tokens.length >= 2) {
      // Check if token[0] is grade like '10','11','12' and token[1] is room
      if (/^(10|11|12)$/.test(tokens[0]) && tokens[1]) {
        roomName = tokens[1];
        studentCount = parseInt(tokens[2], 10) || 28;
        zone = tokens[3] || '';
      } else if (/^\d+$/.test(tokens[0]) && /[A-Za-zÀ-ỹ]/.test(tokens[1])) {
        // STT + Room + Count
        roomName = tokens[1];
        studentCount = parseInt(tokens[2], 10) || 28;
        zone = tokens[3] || '';
      } else {
        roomName = tokens[0];
        studentCount = parseInt(tokens[1], 10) || 28;
        zone = tokens[2] || '';
      }
    } else {
      // Space-separated single line
      const parts = line.split(/\s+/);
      if (parts.length >= 2 && /^(10|11|12)$/.test(parts[0])) {
        roomName = parts[1];
        studentCount = parseInt(parts[2], 10) || 28;
      } else {
        roomName = parts[0];
        studentCount = parseInt(parts[1], 10) || 28;
      }
    }

    if (roomName) {
      const up = stripAccentsUpper(roomName);
      if (up === 'PHÒNG' || up === 'PHONG' || up === 'PHÒNG THI' || up === 'NHÓM' || up === 'STT') {
        continue;
      }
      rooms.push({
        id: nextId('rm'),
        name: roomName.replace(/^Phòng\s+/i, 'P'),
        studentCount,
        zone,
      });
    }
  }
  return rooms;
}

export async function importRoomsFromExcel(arrayBuffer, filename = '') {
  if (filename.toLowerCase().endsWith('.csv')) {
    const text = new TextDecoder('utf-8').decode(arrayBuffer);
    return parseRoomsFromText(text);
  }
  const wb = await readXlsx(arrayBuffer);
  const sheet = wb.sheets[0];
  if (!sheet) return [];
  const lines = [];
  for (let r = 1; r <= sheet.maxRow; r++) {
    const rowMap = sheet.rowsMap.get(r);
    if (!rowMap) continue;
    const vals = [];
    for (let c = 1; c <= Math.min(6, sheet.maxCol); c++) {
      const v = rowMap.get(c);
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        vals.push(String(v).trim());
      }
    }
    if (vals.length > 0) lines.push(vals.join('\t'));
  }
  return parseRoomsFromText(lines.join('\n'));
}

let _pdfJsPromise = null;
export async function ensurePdfJs() {
  if (window.pdfjsLib) return window.pdfjsLib;
  if (_pdfJsPromise) return _pdfJsPromise;

  _pdfJsPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    script.onload = () => {
      if (window.pdfjsLib) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        resolve(window.pdfjsLib);
      } else {
        reject(new Error('Không khởi tạo được pdf.js.'));
      }
    };
    script.onerror = () => {
      _pdfJsPromise = null;
      reject(
        new Error(
          'Không tải được thư viện đọc PDF (có thể máy đang offline). Thầy/Cô vui lòng copy bảng từ PDF/Excel rồi dán vào ô "Dán nhanh danh sách phòng" hoặc nhập từ file Excel/CSV.'
        )
      );
    };
    document.head.appendChild(script);
  });
  return _pdfJsPromise;
}

/**
 * Parses "Thống kê KTTT_*.pdf" into groups:
 * Returns [{ group: '10TN1', grade: '10', totalStudents: 340, rooms: [{ name: 'P1', studentCount: 30 }, ...] }]
 */
export async function importRoomsFromPdf(arrayBuffer) {
  const pdfjsLib = await ensurePdfJs();
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) }).promise;

  // Collect all rows across pages by clustering Y coordinates
  const allRows = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const items = content.items
      .filter((it) => it.str && it.str.trim())
      .map((it) => ({
        str: it.str.trim(),
        x: it.transform[4],
        y: it.transform[5],
      }));

    // Group items by y (tolerance 3pt)
    const rowBuckets = [];
    for (const it of items) {
      let bucket = rowBuckets.find((b) => Math.abs(b.y - it.y) <= 3.5);
      if (!bucket) {
        bucket = { y: it.y, items: [] };
        rowBuckets.push(bucket);
      }
      bucket.items.push(it);
    }
    rowBuckets.sort((a, b) => b.y - a.y);
    for (const b of rowBuckets) {
      b.items.sort((a, c) => a.x - c.x);
      allRows.push(b.items);
    }
  }

  // Detect x-positions of columns from header row ("Nhóm", "Khối", "Phòng", "Số lượng")
  let xNhom = 45;
  let xKhoi = 95;
  let xPhong = 170;
  let xSoLuong = 285;
  let xTshsNhom = 360;

  for (const row of allRows) {
    const texts = row.map((i) => stripAccentsUpper(i.str));
    if (texts.some((t) => t === 'PHÒNG' || t === 'PHONG') && texts.some((t) => t === 'KHỐI' || t === 'KHOI')) {
      for (const it of row) {
        const up = stripAccentsUpper(it.str);
        if (up === 'NHÓM' || up === 'NHOM') xNhom = it.x;
        else if (up === 'KHỐI' || up === 'KHOI') xKhoi = it.x;
        else if (up === 'PHÒNG' || up === 'PHONG') xPhong = it.x;
        else if (up.includes('SỐ LƯỢNG') || up.includes('SO LUONG')) xSoLuong = it.x;
        else if (up.includes('TSHS/NHÓM') || up.includes('TSHS/NHOM')) xTshsNhom = it.x;
      }
      break;
    }
  }

  const pickNearestCol = (x) => {
    const cols = [
      { key: 'nhom', x: xNhom },
      { key: 'khoi', x: xKhoi },
      { key: 'phong', x: xPhong },
      { key: 'soluong', x: xSoLuong },
      { key: 'tshsNhom', x: xTshsNhom },
      { key: 'other', x: xTshsNhom + 80 },
    ];
    let best = cols[0];
    let bestD = Infinity;
    for (const c of cols) {
      const d = Math.abs(x - c.x);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    return best.key;
  };

  // Extract room rows + group labels (note: PDF merged cell for Nhóm sits vertically centered in the group!)
  const parsedEntries = [];
  const groupLabels = [];

  for (let rIdx = 0; rIdx < allRows.length; rIdx++) {
    const row = allRows[rIdx];
    const rowCols = {};
    for (const it of row) {
      const colKey = pickNearestCol(it.x);
      rowCols[colKey] = rowCols[colKey] ? `${rowCols[colKey]} ${it.str}` : it.str;
    }

    const nhomVal = (rowCols.nhom || '').trim();
    const khoiVal = (rowCols.khoi || '').trim();
    const phongVal = (rowCols.phong || '').trim();
    const slVal = (rowCols.soluong || '').trim();

    if (
      nhomVal &&
      /^(10|11|12)[A-Z0-9]+$/i.test(nhomVal)
    ) {
      groupLabels.push({ rIdx, group: nhomVal.toUpperCase() });
    }

    if (/^(10|11|12)$/.test(khoiVal) && phongVal && /^\d+$/.test(slVal)) {
      parsedEntries.push({
        rIdx,
        grade: khoiVal,
        roomName: phongVal,
        studentCount: parseInt(slVal, 10),
        inlineGroup: /^(10|11|12)[A-Z0-9]+$/i.test(nhomVal) ? nhomVal.toUpperCase() : '',
      });
    }
  }

  // Assign each room entry to its nearest group label (or detect boundaries by room index reset)
  // Better: in "Thống kê KTTT_HK 1.pdf", each group's TSHS/Nhóm number and Nhóm label belong to a contiguous block of rooms.
  // Let's group contiguous entries by checking matching nearest group label within same grade!
  const groupsMap = new Map();
  for (const entry of parsedEntries) {
    let grp = entry.inlineGroup;
    if (!grp) {
      // Find closest groupLabel whose prefix matches entry.grade
      let bestDist = Infinity;
      for (const gl of groupLabels) {
        if (!gl.group.startsWith(entry.grade)) continue;
        const d = Math.abs(gl.rIdx - entry.rIdx);
        if (d < bestDist) {
          bestDist = d;
          grp = gl.group;
        }
      }
    }
    grp = grp || `Khối ${entry.grade}`;
    if (!groupsMap.has(grp)) {
      groupsMap.set(grp, { group: grp, grade: entry.grade, rooms: [], totalStudents: 0 });
    }
    const gObj = groupsMap.get(grp);
    gObj.rooms.push({
      id: nextId('rm'),
      name: entry.roomName,
      studentCount: entry.studentCount,
      zone: '',
    });
    gObj.totalStudents += entry.studentCount;
  }

  const groups = Array.from(groupsMap.values());
  if (groups.length === 0) {
    throw new Error('Không tìm thấy bảng phòng thi hợp lệ trong file PDF.');
  }
  return groups;
}

export function generateQuickRooms({
  prefix = 'P',
  from = 1,
  to = 42,
  exclude = '13',
  extra = 'CN1, CN2, HT1, HT2',
  defaultCount = 28,
  groundFloorRange = '1-6',
}) {
  const excluded = new Set(
    String(exclude || '')
      .split(/[,;\s]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
  );

  // Parse ground floor numbers
  const gfSet = new Set();
  const gfMatch = String(groundFloorRange || '').match(/^(\d+)\s*-\s*(\d+)$/);
  if (gfMatch) {
    const a = parseInt(gfMatch[1], 10);
    const b = parseInt(gfMatch[2], 10);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) gfSet.add(i);
  }

  const rooms = [];
  for (let i = from; i <= to; i++) {
    const name = `${prefix}${i}`;
    if (excluded.has(String(i)) || excluded.has(name.toUpperCase())) continue;
    rooms.push({
      id: nextId('rm'),
      name,
      studentCount: i <= 2 ? Math.max(defaultCount, 30) : defaultCount,
      zone: gfSet.has(i) ? 'Tầng trệt' : '',
    });
  }

  const extras = String(extra || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const ex of extras) {
    rooms.push({
      id: nextId('rm'),
      name: ex,
      studentCount: defaultCount,
      zone: '',
    });
  }

  rooms.sort((a, b) => compareRoomNames(a.name, b.name));
  return rooms;
}
