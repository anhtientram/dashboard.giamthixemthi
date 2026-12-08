// js/smart-reports.js
// Generates all 8 extended Excel (.xlsx) administrative reports, ZIP archive, and A4 Print/PDF HTML views.

import { PRIORITY_TIER, auditSmartAssignment } from './smart-filter.js';
import { formatFullName } from './subjects.js';
import { colIndexToLetters, createZip, writeStyledXlsx } from './zip-xlsx.js';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getTierBadgeLabel(t) {
  if (!t) return '';
  if (t.role === 'VP' || t.category === 'Nhân viên') return PRIORITY_TIER.VP_NV.label;
  if (t.category === 'Biên chế') return PRIORITY_TIER.BC.label;
  return PRIORITY_TIER.TG.label;
}

function resolveHeaderMeta(exam) {
  const info = exam?.examInfo || {};
  const fc = exam?.formConfig || {};
  return {
    orgTop: info.orgLine1 || 'SỞ GIÁO DỤC & ĐÀO TẠO TP. HỒ CHÍ MINH',
    unitName: fc.unitName || [info.orgLine2, info.orgLine3].map((x) => (x || '').trim()).filter(Boolean).join(' - ') || 'TRUNG TÂM GDNN-GDTX',
    councilTitle: fc.councilTitle || info.councilName || 'HỘI ĐỒNG COI THI',
    mainTitle: fc.mainTitle || 'DANH SÁCH PHÂN CÔNG GIÁM THỊ COI THI',
    subTitle: fc.subTitle || info.examName || 'KỲ KIỂM TRA',
    schoolYear: info.schoolYear || '2026 - 2027',
    periodText: info.examPeriodText || `${info.startDate || ''} → ${info.endDate || ''}`,
    preparerTitle: fc.preparerTitle || 'NGƯỜI LẬP BẢNG',
    preparerName: fc.preparerName || info.managerName || '',
    signerTitle: fc.signerTitle || 'NGƯỜI DUYỆT / CHỦ TỊCH HỘI ĐỒNG',
    signerName: fc.signerName || '',
    footerText: fc.footerText || '',
  };
}

function buildAdminHeaderRows(meta, totalCols, reportTitle, subtitleExtra = '') {
  const half = Math.max(2, Math.floor(totalCols / 2));
  const rightStart = half + 1;
  const rows = [
    {
      height: 18,
      cells: {
        1: { v: meta.orgTop, s: 'orgName' },
        [rightStart]: { v: 'CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM', s: 'quocHieu' },
      },
    },
    {
      height: 18,
      cells: {
        1: { v: meta.unitName, s: 'subtitle' },
        [rightStart]: { v: 'Độc lập - Tự do - Hạnh phúc', s: 'tieuNgu' },
      },
    },
    { height: 18, cells: { 1: { v: meta.councilTitle, s: 'subtitle' } } },
    { height: 24, cells: { 1: { v: reportTitle || meta.mainTitle, s: 'title' } } },
    {
      height: 19,
      cells: {
        1: {
          v: `${meta.subTitle} · Năm học: ${meta.schoolYear}${meta.periodText ? ` · Thời gian: ${meta.periodText}` : ''}`,
          s: 'subtitle',
        },
      },
    },
  ];
  const lastCol = colIndexToLetters(totalCols);
  const leftEnd = colIndexToLetters(rightStart - 1);
  const rightStartLetter = colIndexToLetters(rightStart);
  const merges = [
    `A1:${leftEnd}1`,
    `${rightStartLetter}1:${lastCol}1`,
    `A2:${leftEnd}2`,
    `${rightStartLetter}2:${lastCol}2`,
    `A3:${lastCol}3`,
    `A4:${lastCol}4`,
    `A5:${lastCol}5`,
  ];
  if (subtitleExtra) {
    rows.push({ height: 18, cells: { 1: { v: subtitleExtra, s: 'meta' } } });
    merges.push(`A6:${lastCol}6`);
  }
  return { rows, merges, rightStart };
}

function appendAdminFooterRows(rows, merges, meta, totalCols, rightStart) {
  const lastCol = colIndexToLetters(totalCols);
  const leftEnd = colIndexToLetters(rightStart - 1);
  const rightStartLetter = colIndexToLetters(rightStart);
  if (meta.footerText) {
    const noteRowNum = rows.length + 1;
    rows.push({ height: 20, cells: { 1: { v: meta.footerText, s: 'note' } } });
    merges.push(`A${noteRowNum}:${lastCol}${noteRowNum}`);
  }
  rows.push({ height: 10, cells: {} });
  const sigTitleRow = rows.length + 1;
  rows.push({
    height: 20,
    cells: {
      1: { v: meta.preparerTitle, s: 'signTitle' },
      [rightStart]: { v: meta.signerTitle, s: 'signTitle' },
    },
  });
  merges.push(`A${sigTitleRow}:${leftEnd}${sigTitleRow}`, `${rightStartLetter}${sigTitleRow}:${lastCol}${sigTitleRow}`);
  rows.push({ height: 34, cells: {} });
  const sigNameRow = rows.length + 1;
  rows.push({
    height: 20,
    cells: {
      1: { v: meta.preparerName, s: 'signTitle' },
      [rightStart]: { v: meta.signerName, s: 'signTitle' },
    },
  });
  merges.push(`A${sigNameRow}:${leftEnd}${sigNameRow}`, `${rightStartLetter}${sigNameRow}:${lastCol}${sigNameRow}`);
}

export const SMART_REPORT_DEFS = [
  { id: 'full_exam', title: '1. Phân công Toàn kỳ thi', sub: 'Danh sách phân công từng ca & phòng thi (A4 Ngang)', orient: 'landscape' },
  { id: 'by_day', title: '2. Phân công theo Ngày thi', sub: 'Mỗi ngày thi một sheet riêng chi tiết phòng & dự phòng (A4 Ngang)', orient: 'landscape' },
  { id: 'by_shift', title: '3. Phân công theo Từng buổi', sub: 'Mỗi buổi/ca thi một sheet kèm VP, GS, Dự phòng (A4 Ngang)', orient: 'landscape' },
  { id: 'by_room', title: '4. Danh sách theo Từng phòng', sub: 'Bảng niêm yết giám thị theo từng phòng thi (A4 Dọc)', orient: 'portrait' },
  { id: 'unassigned', title: '5. GV chưa được phân công', sub: 'Danh sách giáo viên trong DS gốc chưa nhận ca nào (A4 Dọc)', orient: 'portrait' },
  { id: 'ineligible', title: '6. GV không đủ điều kiện', sub: 'Giáo viên Thỉnh giảng ngoài mức 3–5 tiết & lý do (A4 Ngang)', orient: 'landscape' },
  { id: 'reserves', title: '7. Danh sách GV Dự phòng', sub: 'Danh sách giám thị dự phòng theo từng ca thi (A4 Dọc)', orient: 'portrait' },
  { id: 'teacher_stats', title: '8. Thống kê số ca trực GV', sub: 'Tổng hợp số ca phòng, dự phòng, VP/GS theo từng GV (A4 Ngang)', orient: 'landscape' },
];

// ============================================================================
// REPORT 1: FULL EXAM
// ============================================================================
export async function buildReportFullExamXlsx(exam, masterTeachers) {
  const meta = resolveHeaderMeta(exam);
  const tMap = new Map(masterTeachers.map((t) => [t.id, t]));
  const shifts = (exam.shifts || []).filter((s) => s.confirmed);
  const totalCols = 8;
  const { rows, merges, rightStart } = buildAdminHeaderRows(meta, totalCols, `${meta.mainTitle} — TOÀN KỲ THI`);
  const thRowIdx = rows.length + 1;
  rows.push({
    height: 26,
    cells: {
      1: { v: 'STT', s: 'th' },
      2: { v: 'NGÀY / THỨ', s: 'th' },
      3: { v: 'CA / BUỔI THI', s: 'th' },
      4: { v: 'PHÒNG / VAI TRÒ', s: 'th' },
      5: { v: 'HỌ VÀ TÊN GIÁM THỊ', s: 'th' },
      6: { v: 'MÔN', s: 'th' },
      7: { v: 'PHÂN LOẠI / NHÓM', s: 'th' },
      8: { v: 'GHI CHÚ', s: 'th' },
    },
  });

  let stt = 0;
  shifts.forEach((sess) => {
    const sAssign = exam.assignment?.shifts?.[sess.id] || { rooms: {}, reserves: [], vp: [], gs: [], notes: {} };
    const dateCol = [sess.weekday, sess.date].filter(Boolean).join(' ');
    const shiftCol = `${sess.periodOfDay} - ${sess.subject}${sess.startTime ? ` (${sess.startTime}-${sess.endTime})` : ''}`;

    const pushRow = (placeLabel, tId, customNote = '') => {
      const t = tMap.get(tId);
      if (!t) return;
      stt++;
      rows.push({
        height: 21,
        cells: {
          1: { v: stt, s: 'tdCenter' },
          2: { v: dateCol, s: 'tdCenter' },
          3: { v: shiftCol, s: 'tdLeft' },
          4: { v: placeLabel, s: 'tdBoldCenter' },
          5: { v: `${formatFullName(t.ho, t.ten)}${t.healthLimited ? ' (SK yếu)' : ''}`, s: 'tdLeft' },
          6: { v: t.subject, s: 'tdCenter' },
          7: { v: getTierBadgeLabel(t), s: 'tdCenter' },
          8: { v: customNote || '', s: 'tdLeft' },
        },
      });
    };

    const roomList = Array.isArray(sess.roomList) && sess.roomList.length ? sess.roomList : Object.keys(sAssign.rooms || {});
    roomList.forEach((rmName) => {
      const list = sAssign.rooms?.[rmName] || [];
      list.forEach((tId, idx) => {
        pushRow(`${rmName} (GT${idx + 1})`, tId, sAssign.notes?.[`${rmName}|${idx}`] || '');
      });
    });
    (sAssign.reserves || []).forEach((tId, idx) => pushRow('Dự phòng', tId, sAssign.notes?.[`res|${idx}`] || ''));
    (sAssign.vp || []).forEach((tId) => pushRow('Trực VP', tId, 'Nhóm 1'));
    (sAssign.gs || []).forEach((tId) => pushRow('Giám sát', tId, 'Giám sát'));
  });

  appendAdminFooterRows(rows, merges, meta, totalCols, rightStart);
  return writeStyledXlsx({
    sheets: [
      {
        name: 'Phan_Cong_Toan_Ky_Thi',
        cols: [
          { width: 6 },
          { width: 20 },
          { width: 28 },
          { width: 16 },
          { width: 26 },
          { width: 13 },
          { width: 24 },
          { width: 22 },
        ],
        rows,
        merges,
        pageSetup: { orientation: 'landscape' },
        printTitles: `$1:$${thRowIdx}`,
      },
    ],
  });
}

// ============================================================================
// REPORT 2: BY DAY
// ============================================================================
export async function buildReportByDayXlsx(exam, masterTeachers) {
  const meta = resolveHeaderMeta(exam);
  const tMap = new Map(masterTeachers.map((t) => [t.id, t]));
  const shifts = (exam.shifts || []).filter((s) => s.confirmed);
  const byDay = new Map();
  shifts.forEach((s) => {
    const key = [s.weekday, s.date].filter(Boolean).join(' ') || 'Chưa rõ ngày';
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(s);
  });

  const sheets = [];
  Array.from(byDay.entries()).forEach(([dayLabel, dayShifts], idx) => {
    const totalCols = 7;
    const { rows, merges, rightStart } = buildAdminHeaderRows(meta, totalCols, `DANH SÁCH GIÁM THỊ NGÀY ${dayLabel.toUpperCase()}`);
    const thRowIdx = rows.length + 1;
    rows.push({
      height: 25,
      cells: {
        1: { v: 'STT', s: 'th' },
        2: { v: 'BUỔI / MÔN THI', s: 'th' },
        3: { v: 'PHÒNG / VAI TRÒ', s: 'th' },
        4: { v: 'HỌ VÀ TÊN', s: 'th' },
        5: { v: 'MÔN DẠY', s: 'th' },
        6: { v: 'PHÂN LOẠI', s: 'th' },
        7: { v: 'GHI CHÚ', s: 'th' },
      },
    });
    let stt = 0;
    dayShifts.forEach((sess) => {
      const sAssign = exam.assignment?.shifts?.[sess.id] || { rooms: {}, reserves: [], vp: [], gs: [] };
      const roomList = Array.isArray(sess.roomList) && sess.roomList.length ? sess.roomList : Object.keys(sAssign.rooms || {});
      const add = (role, tId, note = '') => {
        const t = tMap.get(tId);
        if (!t) return;
        stt++;
        rows.push({
          height: 21,
          cells: {
            1: { v: stt, s: 'tdCenter' },
            2: { v: `${sess.periodOfDay} - ${sess.subject}`, s: 'tdLeft' },
            3: { v: role, s: 'tdBoldCenter' },
            4: { v: formatFullName(t.ho, t.ten), s: 'tdLeft' },
            5: { v: t.subject, s: 'tdCenter' },
            6: { v: t.category, s: 'tdCenter' },
            7: { v: note, s: 'tdLeft' },
          },
        });
      };
      roomList.forEach((rm) => (sAssign.rooms?.[rm] || []).forEach((id, i) => add(`${rm} (GT${i + 1})`, id)));
      (sAssign.reserves || []).forEach((id) => add('Dự phòng', id));
      (sAssign.vp || []).forEach((id) => add('Trực VP', id));
      (sAssign.gs || []).forEach((id) => add('Giám sát', id));
    });
    appendAdminFooterRows(rows, merges, meta, totalCols, rightStart);
    sheets.push({
      name: `Ngay_${idx + 1}_${dayLabel}`.slice(0, 30),
      cols: [{ width: 6 }, { width: 26 }, { width: 16 }, { width: 26 }, { width: 14 }, { width: 14 }, { width: 22 }],
      rows,
      merges,
      pageSetup: { orientation: 'landscape' },
      printTitles: `$1:$${thRowIdx}`,
    });
  });

  if (sheets.length === 0) sheets.push({ name: 'Trong', cols: [{ width: 30 }], rows: [{ height: 22, cells: { 1: { v: 'Chưa có ca thi đã xác nhận', s: 'note' } } }], merges: [] });
  return writeStyledXlsx({ sheets });
}

// ============================================================================
// REPORT 3: BY SHIFT
// ============================================================================
export async function buildReportByShiftXlsx(exam, masterTeachers) {
  const meta = resolveHeaderMeta(exam);
  const tMap = new Map(masterTeachers.map((t) => [t.id, t]));
  const shifts = (exam.shifts || []).filter((s) => s.confirmed);

  const sheets = shifts.map((sess, idx) => {
    const sAssign = exam.assignment?.shifts?.[sess.id] || { rooms: {}, reserves: [], vp: [], gs: [] };
    const roomList = Array.isArray(sess.roomList) && sess.roomList.length ? sess.roomList : Object.keys(sAssign.rooms || {});
    const maxSlots = Math.max(2, Number(exam.filterConfig?.proctorsPerRoom) || 2);
    const totalCols = 2 + maxSlots * 2 + 1;
    const { rows, merges, rightStart } = buildAdminHeaderRows(
      meta,
      totalCols,
      `PHÂN CÔNG CA THI: ${sess.weekday.toUpperCase()} - ${sess.periodOfDay.toUpperCase()}`,
      `Môn thi: ${sess.subject}${sess.date ? ` | Ngày: ${sess.date}` : ''}${sess.startTime ? ` | Giờ: ${sess.startTime}-${sess.endTime}` : ''} | Số phòng: ${roomList.length}`
    );
    const thRowIdx = rows.length + 1;
    const thCells = { 1: { v: 'STT', s: 'th' }, 2: { v: 'PHÒNG THI', s: 'th' } };
    for (let i = 0; i < maxSlots; i++) {
      thCells[3 + i * 2] = { v: `GIÁM THỊ ${i + 1}`, s: 'th' };
      thCells[4 + i * 2] = { v: 'MÔN / NHÓM', s: 'th' };
    }
    thCells[totalCols] = { v: 'GHI CHÚ', s: 'th' };
    rows.push({ height: 26, cells: thCells });

    roomList.forEach((rm, rIdx) => {
      const ids = sAssign.rooms?.[rm] || [];
      const cells = {
        1: { v: rIdx + 1, s: 'tdCenter' },
        2: { v: rm, s: 'tdBoldCenter' },
      };
      for (let i = 0; i < maxSlots; i++) {
        const t = ids[i] ? tMap.get(ids[i]) : null;
        cells[3 + i * 2] = { v: t ? formatFullName(t.ho, t.ten) : '', s: 'tdLeft' };
        cells[4 + i * 2] = { v: t ? `${t.subject} (${t.category})` : '', s: 'tdCenter' };
      }
      cells[totalCols] = { v: sAssign.notes?.[`${rm}|0`] || '', s: 'tdLeft' };
      rows.push({ height: 21, cells });
    });

    const extras = [
      ['Dự phòng', sAssign.reserves || []],
      ['Trực Văn phòng (VP)', sAssign.vp || []],
      ['Giám sát (GS)', sAssign.gs || []],
    ];
    extras.forEach(([label, ids]) => {
      if (!ids.length) return;
      const rNum = rows.length + 1;
      rows.push({
        height: 22,
        cells: {
          1: { v: label, s: 'tdBoldLeft' },
          3: { v: ids.map((id) => tMap.get(id)).filter(Boolean).map((t) => `${formatFullName(t.ho, t.ten)} (${t.subject})`).join('; '), s: 'tdLeft' },
        },
      });
      merges.push(`A${rNum}:B${rNum}`, `C${rNum}:${colIndexToLetters(totalCols)}${rNum}`);
    });

    appendAdminFooterRows(rows, merges, meta, totalCols, rightStart);
    return {
      name: `Ca${idx + 1}_${sess.periodOfDay}_${sess.subject}`.slice(0, 30),
      cols: [
        { width: 6 },
        { width: 14 },
        ...Array.from({ length: maxSlots }, () => [{ width: 24 }, { width: 18 }]).flat(),
        { width: 18 },
      ],
      rows,
      merges,
      pageSetup: { orientation: 'landscape' },
      printTitles: `$1:$${thRowIdx}`,
    };
  });

  if (sheets.length === 0) sheets.push({ name: 'Trong', cols: [{ width: 30 }], rows: [{ height: 22, cells: { 1: { v: 'Chưa có ca thi đã xác nhận', s: 'note' } } }], merges: [] });
  return writeStyledXlsx({ sheets });
}

// ============================================================================
// REPORT 4: BY ROOM
// ============================================================================
export async function buildReportByRoomXlsx(exam, masterTeachers) {
  const meta = resolveHeaderMeta(exam);
  const tMap = new Map(masterTeachers.map((t) => [t.id, t]));
  const shifts = (exam.shifts || []).filter((s) => s.confirmed);
  const allRoomsSet = new Set();
  shifts.forEach((s) => (s.roomList || []).forEach((r) => allRoomsSet.add(r)));
  const totalCols = 6;
  const { rows, merges, rightStart } = buildAdminHeaderRows(meta, totalCols, 'BẢNG PHÂN CÔNG GIÁM THỊ THEO PHÒNG THI');
  const thRowIdx = rows.length + 1;
  rows.push({
    height: 25,
    cells: {
      1: { v: 'PHÒNG THI', s: 'th' },
      2: { v: 'CA THI', s: 'th' },
      3: { v: 'NGÀY / BUỔI', s: 'th' },
      4: { v: 'VỊ TRÍ', s: 'th' },
      5: { v: 'GIÁM THỊ', s: 'th' },
      6: { v: 'MÔN DẠY', s: 'th' },
    },
  });

  Array.from(allRoomsSet).forEach((rm) => {
    shifts.forEach((sess) => {
      const sAssign = exam.assignment?.shifts?.[sess.id];
      const ids = sAssign?.rooms?.[rm] || [];
      if (!ids.length) return;
      ids.forEach((id, i) => {
        const t = tMap.get(id);
        rows.push({
          height: 21,
          cells: {
            1: { v: rm, s: 'tdBoldCenter' },
            2: { v: sess.subject, s: 'tdLeft' },
            3: { v: `${sess.weekday} ${sess.periodOfDay} (${sess.date || ''})`, s: 'tdCenter' },
            4: { v: `GT${i + 1}`, s: 'tdCenter' },
            5: { v: t ? formatFullName(t.ho, t.ten) : '—', s: 'tdLeft' },
            6: { v: t ? t.subject : '', s: 'tdCenter' },
          },
        });
      });
    });
  });

  appendAdminFooterRows(rows, merges, meta, totalCols, rightStart);
  return writeStyledXlsx({
    sheets: [
      {
        name: 'Theo_Tung_Phong',
        cols: [{ width: 13 }, { width: 20 }, { width: 24 }, { width: 9 }, { width: 26 }, { width: 15 }],
        rows,
        merges,
        pageSetup: { orientation: 'portrait' },
        printTitles: `$1:$${thRowIdx}`,
      },
    ],
  });
}

// ============================================================================
// REPORT 5: UNASSIGNED TEACHERS
// ============================================================================
export async function buildReportUnassignedXlsx(exam, masterTeachers) {
  const meta = resolveHeaderMeta(exam);
  const audit = auditSmartAssignment(exam.shifts, exam.assignment, exam.filterResult, masterTeachers, exam.filterConfig);
  const totalCols = 6;
  const { rows, merges, rightStart } = buildAdminHeaderRows(meta, totalCols, 'DANH SÁCH GIÁO VIÊN CHƯA ĐƯỢC PHÂN CÔNG');
  const thRowIdx = rows.length + 1;
  rows.push({
    height: 25,
    cells: {
      1: { v: 'STT', s: 'th' },
      2: { v: 'MÃ GV', s: 'th' },
      3: { v: 'HỌ VÀ TÊN', s: 'th' },
      4: { v: 'MÔN DẠY', s: 'th' },
      5: { v: 'PHÂN LOẠI / VAI TRÒ', s: 'th' },
      6: { v: 'GHI CHÚ', s: 'th' },
    },
  });
  audit.unassignedTeachers.forEach((w, i) => {
    const t = w.teacher;
    rows.push({
      height: 21,
      cells: {
        1: { v: i + 1, s: 'tdCenter' },
        2: { v: t.code || '', s: 'tdCenter' },
        3: { v: formatFullName(t.ho, t.ten), s: 'tdLeft' },
        4: { v: t.subject, s: 'tdCenter' },
        5: { v: `${t.category} (${t.role})`, s: 'tdCenter' },
        6: { v: t.note || '', s: 'tdLeft' },
      },
    });
  });
  appendAdminFooterRows(rows, merges, meta, totalCols, rightStart);
  return writeStyledXlsx({
    sheets: [
      {
        name: 'GV_Chua_Phan_Cong',
        cols: [{ width: 6 }, { width: 11 }, { width: 26 }, { width: 15 }, { width: 22 }, { width: 24 }],
        rows,
        merges,
        pageSetup: { orientation: 'portrait' },
        printTitles: `$1:$${thRowIdx}`,
      },
    ],
  });
}

// ============================================================================
// REPORT 6: INELIGIBLE TEACHERS (WITH REASONS)
// ============================================================================
export async function buildReportIneligibleXlsx(exam, masterTeachers) {
  const meta = resolveHeaderMeta(exam);
  const shifts = (exam.shifts || []).filter((s) => s.confirmed);
  const totalCols = 7;
  const { rows, merges, rightStart } = buildAdminHeaderRows(meta, totalCols, 'DANH SÁCH GIÁO VIÊN KHÔNG ĐỦ ĐIỀU KIỆN THEO CA');
  const thRowIdx = rows.length + 1;
  rows.push({
    height: 25,
    cells: {
      1: { v: 'STT', s: 'th' },
      2: { v: 'CA THI', s: 'th' },
      3: { v: 'MÃ GV', s: 'th' },
      4: { v: 'HỌ VÀ TÊN', s: 'th' },
      5: { v: 'MÔN / PHÂN LOẠI', s: 'th' },
      6: { v: 'SỐ TIẾT DẠY', s: 'th' },
      7: { v: 'LÝ DO KHÔNG ĐỦ ĐIỀU KIỆN', s: 'th' },
    },
  });
  let stt = 0;
  shifts.forEach((sess) => {
    const fShift = exam.filterResult?.perShift?.[sess.id];
    (fShift?.ineligible || []).forEach((item) => {
      stt++;
      const t = item.teacher;
      rows.push({
        height: 21,
        cells: {
          1: { v: stt, s: 'tdCenter' },
          2: { v: `${sess.weekday} ${sess.periodOfDay} (${sess.subject})`, s: 'tdLeft' },
          3: { v: t.code || '', s: 'tdCenter' },
          4: { v: formatFullName(t.ho, t.ten), s: 'tdLeft' },
          5: { v: `${t.subject} (${t.category})`, s: 'tdCenter' },
          6: { v: item.periods ?? 0, s: 'tdCenter' },
          7: { v: item.reason || '', s: 'tdLeft' },
        },
      });
    });
  });
  appendAdminFooterRows(rows, merges, meta, totalCols, rightStart);
  return writeStyledXlsx({
    sheets: [
      {
        name: 'GV_Khong_Du_Dieu_Kien',
        cols: [{ width: 6 }, { width: 26 }, { width: 10 }, { width: 25 }, { width: 22 }, { width: 13 }, { width: 34 }],
        rows,
        merges,
        pageSetup: { orientation: 'landscape' },
        printTitles: `$1:$${thRowIdx}`,
      },
    ],
  });
}

// ============================================================================
// REPORT 7: RESERVES
// ============================================================================
export async function buildReportReservesXlsx(exam, masterTeachers) {
  const meta = resolveHeaderMeta(exam);
  const tMap = new Map(masterTeachers.map((t) => [t.id, t]));
  const shifts = (exam.shifts || []).filter((s) => s.confirmed);
  const totalCols = 6;
  const { rows, merges, rightStart } = buildAdminHeaderRows(meta, totalCols, 'DANH SÁCH GIÁM THỊ DỰ PHÒNG THEO CA THI');
  const thRowIdx = rows.length + 1;
  rows.push({
    height: 25,
    cells: {
      1: { v: 'STT', s: 'th' },
      2: { v: 'CA THI', s: 'th' },
      3: { v: 'MÃ GV', s: 'th' },
      4: { v: 'HỌ VÀ TÊN', s: 'th' },
      5: { v: 'MÔN DẠY', s: 'th' },
      6: { v: 'NHÓM ƯU TIÊN', s: 'th' },
    },
  });
  let stt = 0;
  shifts.forEach((sess) => {
    const resIds = exam.assignment?.shifts?.[sess.id]?.reserves || [];
    resIds.forEach((id) => {
      const t = tMap.get(id);
      if (!t) return;
      stt++;
      rows.push({
        height: 21,
        cells: {
          1: { v: stt, s: 'tdCenter' },
          2: { v: `${sess.weekday} ${sess.periodOfDay} - ${sess.subject}`, s: 'tdLeft' },
          3: { v: t.code || '', s: 'tdCenter' },
          4: { v: formatFullName(t.ho, t.ten), s: 'tdLeft' },
          5: { v: t.subject, s: 'tdCenter' },
          6: { v: getTierBadgeLabel(t), s: 'tdCenter' },
        },
      });
    });
  });
  appendAdminFooterRows(rows, merges, meta, totalCols, rightStart);
  return writeStyledXlsx({
    sheets: [
      {
        name: 'GV_Du_Phong',
        cols: [{ width: 6 }, { width: 28 }, { width: 10 }, { width: 26 }, { width: 14 }, { width: 24 }],
        rows,
        merges,
        pageSetup: { orientation: 'portrait' },
        printTitles: `$1:$${thRowIdx}`,
      },
    ],
  });
}

// ============================================================================
// REPORT 8: TEACHER WORKLOAD SUMMARY
// ============================================================================
export async function buildReportTeacherStatsXlsx(exam, masterTeachers) {
  const meta = resolveHeaderMeta(exam);
  const audit = auditSmartAssignment(exam.shifts, exam.assignment, exam.filterResult, masterTeachers, exam.filterConfig);
  const totalCols = 9;
  const { rows, merges, rightStart } = buildAdminHeaderRows(meta, totalCols, 'BẢNG THỐNG KÊ SỐ CA TRỰC CỦA TỪNG GIÁO VIÊN');
  const thRowIdx = rows.length + 1;
  rows.push({
    height: 26,
    cells: {
      1: { v: 'STT', s: 'th' },
      2: { v: 'MÃ GV', s: 'th' },
      3: { v: 'HỌ VÀ TÊN', s: 'th' },
      4: { v: 'MÔN', s: 'th' },
      5: { v: 'PHÂN LOẠI', s: 'th' },
      6: { v: 'CA PHÒNG THI', s: 'th' },
      7: { v: 'CA DỰ PHÒNG', s: 'th' },
      8: { v: 'VP / GS', s: 'th' },
      9: { v: 'TỔNG CA TRỰC', s: 'th' },
    },
  });

  audit.workloadList.forEach((w, i) => {
    const t = w.teacher;
    rows.push({
      height: 21,
      cells: {
        1: { v: i + 1, s: 'tdCenter' },
        2: { v: t.code || '', s: 'tdCenter' },
        3: { v: formatFullName(t.ho, t.ten), s: 'tdLeft' },
        4: { v: t.subject, s: 'tdCenter' },
        5: { v: t.category, s: 'tdCenter' },
        6: { v: w.roomShifts, s: 'tdCenter' },
        7: { v: w.reserveShifts, s: 'tdCenter' },
        8: { v: w.vpGsShifts, s: 'tdCenter' },
        9: { v: w.totalShifts, s: 'tdBoldCenter' },
      },
    });
  });

  appendAdminFooterRows(rows, merges, meta, totalCols, rightStart);
  return writeStyledXlsx({
    sheets: [
      {
        name: 'Thong_Ke_So_Ca_GV',
        cols: [{ width: 6 }, { width: 10 }, { width: 26 }, { width: 14 }, { width: 14 }, { width: 13 }, { width: 13 }, { width: 11 }, { width: 14 }],
        rows,
        merges,
        pageSetup: { orientation: 'landscape' },
        printTitles: `$1:$${thRowIdx}`,
      },
    ],
  });
}

export async function buildSingleSmartReportXlsx(reportId, exam, masterTeachers) {
  if (reportId === 'full_exam') return buildReportFullExamXlsx(exam, masterTeachers);
  if (reportId === 'by_day') return buildReportByDayXlsx(exam, masterTeachers);
  if (reportId === 'by_shift') return buildReportByShiftXlsx(exam, masterTeachers);
  if (reportId === 'by_room') return buildReportByRoomXlsx(exam, masterTeachers);
  if (reportId === 'unassigned') return buildReportUnassignedXlsx(exam, masterTeachers);
  if (reportId === 'ineligible') return buildReportIneligibleXlsx(exam, masterTeachers);
  if (reportId === 'reserves') return buildReportReservesXlsx(exam, masterTeachers);
  return buildReportTeacherStatsXlsx(exam, masterTeachers);
}

export async function buildSmartReportsZip(exam, masterTeachers) {
  const entries = [];
  for (const def of SMART_REPORT_DEFS) {
    const bytes = await buildSingleSmartReportXlsx(def.id, exam, masterTeachers);
    entries.push({ name: `${def.id}.xlsx`, data: bytes });
  }
  return createZip(entries);
}

// ============================================================================
// PRINT / PDF PREVIEW HTML
// ============================================================================
export function renderSmartReportPrintHtml(reportId, exam, masterTeachers) {
  const meta = resolveHeaderMeta(exam);
  const tMap = new Map(masterTeachers.map((t) => [t.id, t]));
  const shifts = (exam.shifts || []).filter((s) => s.confirmed);
  const def = SMART_REPORT_DEFS.find((d) => d.id === reportId) || SMART_REPORT_DEFS[0];

  const headerHtml = (title) => `
    <div class="doc-header-split">
      <div>
        <div>${esc(meta.orgTop)}</div>
        <div><strong>${esc(meta.unitName)}</strong></div>
        <div style="font-size:10pt">${esc(meta.councilTitle)}</div>
      </div>
      <div>
        <div><strong>CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM</strong></div>
        <div class="doc-tieu-ngu">Độc lập - Tự do - Hạnh phúc</div>
      </div>
    </div>
    <div class="doc-main-title">${esc(title || meta.mainTitle)}</div>
    <div class="doc-sub-title">${esc(meta.subTitle)} · Năm học ${esc(meta.schoolYear)}</div>
    <div class="doc-meta-center">${esc(meta.periodText)}</div>
  `;

  const footerHtml = () => `
    ${meta.footerText ? `<div class="doc-notes">${esc(meta.footerText)}</div>` : ''}
    <div class="doc-sign-row">
      <div>
        <div><strong>${esc(meta.preparerTitle)}</strong></div>
        <div style="margin-top:36pt"><strong>${esc(meta.preparerName)}</strong></div>
      </div>
      <div>
        <div><strong>${esc(meta.signerTitle)}</strong></div>
        <div style="margin-top:36pt"><strong>${esc(meta.signerName)}</strong></div>
      </div>
    </div>
  `;

  let bodyHtml = '';
  if (reportId === 'full_exam' || reportId === 'by_day' || reportId === 'by_shift') {
    let stt = 0;
    const trs = [];
    shifts.forEach((sess) => {
      const sAssign = exam.assignment?.shifts?.[sess.id] || { rooms: {}, reserves: [], vp: [], gs: [] };
      const roomList = Array.isArray(sess.roomList) && sess.roomList.length ? sess.roomList : Object.keys(sAssign.rooms || {});
      const pushTr = (place, tId) => {
        const t = tMap.get(tId);
        if (!t) return;
        stt++;
        trs.push(`<tr>
          <td class="c">${stt}</td>
          <td class="c">${esc([sess.weekday, sess.date].filter(Boolean).join(' '))}</td>
          <td>${esc(sess.periodOfDay)} - ${esc(sess.subject)}</td>
          <td class="c b">${esc(place)}</td>
          <td>${esc(formatFullName(t.ho, t.ten))}</td>
          <td class="c">${esc(t.subject)}</td>
          <td class="c">${esc(t.category)}</td>
        </tr>`);
      };
      roomList.forEach((rm) => (sAssign.rooms?.[rm] || []).forEach((id, i) => pushTr(`${rm} (GT${i + 1})`, id)));
      (sAssign.reserves || []).forEach((id) => pushTr('Dự phòng', id));
      (sAssign.vp || []).forEach((id) => pushTr('Trực VP', id));
      (sAssign.gs || []).forEach((id) => pushTr('Giám sát', id));
    });
    bodyHtml = `
      ${headerHtml(def.title.replace(/^\d+\.\s*/, '').toUpperCase())}
      <table class="doc-table compact">
        <thead><tr><th>STT</th><th>Ngày/Thứ</th><th>Ca thi</th><th>Phòng / Vai trò</th><th>Họ và tên</th><th>Môn</th><th>Phân loại</th></tr></thead>
        <tbody>${trs.join('') || '<tr><td colspan="7" class="c">Chưa có dữ liệu phân công</td></tr>'}</tbody>
      </table>
      ${footerHtml()}
    `;
  } else if (reportId === 'by_room') {
    const trs = [];
    const allRooms = new Set();
    shifts.forEach((s) => (s.roomList || []).forEach((r) => allRooms.add(r)));
    Array.from(allRooms).forEach((rm) => {
      shifts.forEach((sess) => {
        (exam.assignment?.shifts?.[sess.id]?.rooms?.[rm] || []).forEach((id, i) => {
          const t = tMap.get(id);
          trs.push(`<tr><td class="c b">${esc(rm)}</td><td>${esc(sess.subject)}</td><td class="c">${esc(sess.weekday)} ${esc(sess.periodOfDay)}</td><td class="c">GT${i + 1}</td><td>${t ? esc(formatFullName(t.ho, t.ten)) : '—'}</td><td class="c">${t ? esc(t.subject) : ''}</td></tr>`);
        });
      });
    });
    bodyHtml = `
      ${headerHtml('DANH SÁCH GIÁM THỊ THEO TỪNG PHÒNG THI')}
      <table class="doc-table compact">
        <thead><tr><th>Phòng</th><th>Môn thi</th><th>Ngày/Buổi</th><th>Vị trí</th><th>Họ và tên</th><th>Môn dạy</th></tr></thead>
        <tbody>${trs.join('') || '<tr><td colspan="6" class="c">Chưa có dữ liệu</td></tr>'}</tbody>
      </table>
      ${footerHtml()}
    `;
  } else if (reportId === 'ineligible') {
    let stt = 0;
    const trs = [];
    shifts.forEach((sess) => {
      (exam.filterResult?.perShift?.[sess.id]?.ineligible || []).forEach((item) => {
        stt++;
        const t = item.teacher;
        trs.push(`<tr><td class="c">${stt}</td><td>${esc(sess.weekday)} ${esc(sess.periodOfDay)} (${esc(sess.subject)})</td><td class="c">${esc(t.code)}</td><td>${esc(formatFullName(t.ho, t.ten))}</td><td class="c">${esc(t.category)}</td><td class="c">${item.periods ?? 0}</td><td>${esc(item.reason)}</td></tr>`);
      });
    });
    bodyHtml = `
      ${headerHtml('DANH SÁCH GIÁO VIÊN KHÔNG ĐỦ ĐIỀU KIỆN COI THI')}
      <table class="doc-table compact">
        <thead><tr><th>STT</th><th>Ca thi</th><th>Mã GV</th><th>Họ và tên</th><th>Phân loại</th><th>Số tiết</th><th>Lý do</th></tr></thead>
        <tbody>${trs.join('') || '<tr><td colspan="7" class="c">Không có giáo viên bị loại</td></tr>'}</tbody>
      </table>
      ${footerHtml()}
    `;
  } else if (reportId === 'reserves') {
    let stt = 0;
    const trs = [];
    shifts.forEach((sess) => {
      (exam.assignment?.shifts?.[sess.id]?.reserves || []).forEach((id) => {
        const t = tMap.get(id);
        if (!t) return;
        stt++;
        trs.push(`<tr><td class="c">${stt}</td><td>${esc(sess.weekday)} ${esc(sess.periodOfDay)} - ${esc(sess.subject)}</td><td class="c">${esc(t.code)}</td><td>${esc(formatFullName(t.ho, t.ten))}</td><td class="c">${esc(t.subject)}</td><td class="c">${esc(t.category)}</td></tr>`);
      });
    });
    bodyHtml = `
      ${headerHtml('DANH SÁCH GIÁM THỊ DỰ PHÒNG')}
      <table class="doc-table compact">
        <thead><tr><th>STT</th><th>Ca thi</th><th>Mã GV</th><th>Họ và tên</th><th>Môn dạy</th><th>Phân loại</th></tr></thead>
        <tbody>${trs.join('') || '<tr><td colspan="6" class="c">Chưa có giám thị dự phòng</td></tr>'}</tbody>
      </table>
      ${footerHtml()}
    `;
  } else {
    const audit = auditSmartAssignment(exam.shifts, exam.assignment, exam.filterResult, masterTeachers, exam.filterConfig);
    const list = reportId === 'unassigned' ? audit.unassignedTeachers : audit.workloadList;
    const trs = list.map(
      (w, i) => `<tr><td class="c">${i + 1}</td><td class="c">${esc(w.teacher.code)}</td><td>${esc(formatFullName(w.teacher.ho, w.teacher.ten))}</td><td class="c">${esc(w.teacher.subject)}</td><td class="c">${esc(w.teacher.category)}</td>${reportId === 'unassigned' ? `<td>${esc(w.teacher.note || '')}</td>` : `<td class="c">${w.roomShifts}</td><td class="c">${w.reserveShifts}</td><td class="c">${w.vpGsShifts}</td><td class="c b">${w.totalShifts}</td>`}</tr>`
    );
    bodyHtml = `
      ${headerHtml(reportId === 'unassigned' ? 'DANH SÁCH GIÁO VIÊN CHƯA ĐƯỢC PHÂN CÔNG' : 'BẢNG THỐNG KÊ SỐ CA TRỰC CỦA TỪNG GIÁO VIÊN')}
      <table class="doc-table compact">
        <thead><tr><th>STT</th><th>Mã GV</th><th>Họ và tên</th><th>Môn</th><th>Phân loại</th>${reportId === 'unassigned' ? '<th>Ghi chú</th>' : '<th>Phòng</th><th>Dự phòng</th><th>VP/GS</th><th>Tổng ca</th>'}</tr></thead>
        <tbody>${trs.join('') || '<tr><td colspan="9" class="c">Không có dữ liệu</td></tr>'}</tbody>
      </table>
      ${footerHtml()}
    `;
  }

  return `<div class="a4-sheet ${def.orient}">${bodyHtml}</div>`;
}
