// js/exporters.js
// Generates all 5 official Excel (.xlsx) files, ZIP bundle, and A4 print-ready HTML previews.

import { auditSchedule, getSessionActiveRooms } from './scheduler.js';
import { formatFullName } from './subjects.js';
import { colIndexToLetters, createZip, writeStyledXlsx } from './zip-xlsx.js';

function formatRoomDisplay(roomName) {
  const s = String(roomName || '').trim();
  if (!s) return '';
  if (/^phòng/i.test(s)) return s;
  if (/^P(\d+)$/i.test(s)) return `Phòng ${s.slice(1)}`;
  if (/^(CN|HT)/i.test(s)) return `Phòng ${s}`;
  return `Phòng ${s}`;
}

function formatShortRoom(roomName) {
  return String(roomName || '').replace(/^Phòng\s+/i, 'P').trim();
}

function sessionDateLabel(sess) {
  if (sess.weekday && sess.date) return `${sess.weekday} ${sess.date}`;
  return sess.date || sess.weekday || '';
}

function buildTeacherMap(council) {
  return new Map((council.teachers || []).map((t) => [t.id, t]));
}

function getDutyLists(council, sess, schedule) {
  const dutyMatrix = council.dutyMatrix || {};
  const teachers = council.teachers || [];
  const vp = [];
  const gs = [];
  for (const t of teachers) {
    const mk = dutyMatrix[t.id]?.[sess.id] || '';
    if (mk === 'VP') vp.push(t);
    else if (mk === 'GS') gs.push(t);
  }
  const tMap = buildTeacherMap(council);
  const gt3Ids = schedule?.sessions?.[sess.id]?.gt3 || [];
  const gt3 = gt3Ids.map((id) => tMap.get(id)).filter(Boolean);
  return { vp, gs, gt3 };
}

function safeFilePart(str) {
  return String(str || 'HoiDong')
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function getOrgHeader(appMeta = {}) {
  const line1 =
    appMeta.orgLine1 !== undefined
      ? String(appMeta.orgLine1)
      : 'SỞ GIÁO DỤC & ĐÀO TẠO TP. HỒ CHÍ MINH';
  const line2 =
    appMeta.orgLine2 !== undefined
      ? String(appMeta.orgLine2)
      : appMeta.shortOrgName !== undefined
      ? String(appMeta.shortOrgName)
      : 'TRUNG TÂM GIÁO DỤC NGHỀ NGHIỆP';
  const line3 =
    appMeta.orgLine3 !== undefined
      ? String(appMeta.orgLine3)
      : 'GIÁO DỤC THƯỜNG XUYÊN QUẬN 12';
  const combinedUnit =
    [line2, line3]
      .map((s) => s.trim())
      .filter(Boolean)
      .join(' - ') ||
    String(appMeta.shortOrgName || '').trim() ||
    '';
  return { line1, line2, line3, combinedUnit };
}

function splitHeaderAndSchoolYear(council) {
  const examTitle = String(council.examTitle || 'HỘI ĐỒNG COI KIỂM TRA').trim();
  const rawCohort = String(council.cohortTitle || council.name || '').trim();
  const yearMatch = rawCohort.match(/(?:[-–|]\s*)?NĂM HỌC\s*[:\-]?\s*(.+)$/i);
  const cleanCohort = rawCohort.replace(/\s*(?:[-–|]\s*)?NĂM HỌC\s*[:\-]?.+$/i, '').trim();
  const yr = String(council.schoolYear || (yearMatch ? yearMatch[1] : '') || '2026 - 2027').trim();
  const headerLine =
    cleanCohort && cleanCohort.toUpperCase() !== examTitle.toUpperCase()
      ? `${examTitle} - ${cleanCohort}`
      : examTitle;
  return {
    examTitle,
    cleanCohort: cleanCohort || council.name || '',
    schoolYear: yr,
    schoolYearLine: `NĂM HỌC ${yr}`,
    headerLine,
  };
}

/**
 * Resolves File 1B roster & duty marks using actual assigned rooms (or dutyMatrix if unscheduled),
 * keeping ONLY teachers who actually have an active duty ('x', 'VP', 'GS') in at least one session.
 */
function getEffectiveFile1BRoster(council, schedule = null) {
  const sessions = council.sessions || [];
  const teachers = council.teachers || [];
  const dutyMatrix = council.dutyMatrix || {};
  const hasSchedule = Boolean(schedule && schedule.sessions && Object.keys(schedule.sessions).length > 0);

  const sessionAssignedSets = new Map();
  if (hasSchedule) {
    sessions.forEach((s) => {
      const assigned = new Set();
      const sa = schedule.sessions[s.id];
      if (sa) {
        Object.values(sa.rooms || {}).forEach((pair) => {
          if (pair?.gt1) assigned.add(pair.gt1);
          if (pair?.gt2) assigned.add(pair.gt2);
        });
        (sa.gt3 || []).forEach((id) => {
          if (id) assigned.add(id);
        });
      }
      sessionAssignedSets.set(s.id, assigned);
    });
  }

  const effectiveMarks = {};
  const activeTeachers = [];

  teachers.forEach((t) => {
    const marks = {};
    let hasAnyDuty = false;
    sessions.forEach((s) => {
      const rawMk = dutyMatrix[t.id]?.[s.id] || '';
      let mk = '';
      if (hasSchedule) {
        const assignedSet = sessionAssignedSets.get(s.id);
        if (assignedSet && assignedSet.has(t.id)) {
          mk = 'x';
        } else if (rawMk === 'VP' || rawMk === 'GS') {
          mk = rawMk;
        }
      } else {
        mk = rawMk;
      }
      marks[s.id] = mk;
      if (mk === 'x' || mk === 'VP' || mk === 'GS') {
        hasAnyDuty = true;
      }
    });
    if (hasAnyDuty) {
      effectiveMarks[t.id] = marks;
      activeTeachers.push(t);
    }
  });

  return { teachers: activeTeachers, effectiveMarks };
}

// ============================================================================
// FILE 1A: DANH SÁCH PHÂN CÔNG GIÁM THỊ COI THI (Từng buổi + Tổng hợp theo GV)
// ============================================================================
export async function buildFile1A_AssignmentXlsx(council, schedule, appMeta) {
  const tMap = buildTeacherMap(council);
  const sessions = council.sessions || [];
  const org = getOrgHeader(appMeta);
  const sheets = [];

  sessions.forEach((sess, idx) => {
    const rooms = getSessionActiveRooms(council, sess);
    const sessAssign = schedule?.sessions?.[sess.id] || { rooms: {}, gt3: [] };
    const { vp, gs, gt3 } = getDutyLists(council, sess, schedule);

    const rows = [
      { height: 20, cells: { 1: { v: org.combinedUnit || org.line1, s: 'quocHieu' } } },
      { height: 20, cells: { 1: { v: `${council.examTitle || 'DANH SÁCH GIÁM THỊ COI THI'} - ${council.cohortTitle || council.name}`, s: 'subtitle' } } },
      { height: 18, cells: { 1: { v: `NĂM HỌC ${council.schoolYear || '2026 - 2027'}`, s: 'subtitle' } } },
      { height: 22, cells: { 1: { v: `DANH SÁCH PHÂN CÔNG GIÁM THỊ BUỔI THI (${sess.code || `T${idx + 1}`})`, s: 'title' } } },
      {
        height: 20,
        cells: {
          1: { v: `MÔN THI: ${sess.subject}${sess.duration ? ` (${sess.duration})` : ''}`, s: 'metaLeft' },
          4: { v: `Ngày thi: ${sessionDateLabel(sess)}   |   Tổng số phòng: ${rooms.length}`, s: 'metaRight' },
        },
      },
      {
        height: 26,
        cells: {
          1: { v: 'TT', s: 'th' },
          2: { v: 'PHÒNG THI', s: 'th' },
          3: { v: 'GIÁM THỊ 1', s: 'th' },
          4: { v: 'MÔN DẠY', s: 'th' },
          5: { v: 'GIÁM THỊ 2', s: 'th' },
          6: { v: 'MÔN DẠY', s: 'th' },
        },
      },
    ];

    rooms.forEach((rm, rIdx) => {
      const cell = sessAssign.rooms?.[rm.id] || {};
      const t1 = cell.gt1 ? tMap.get(cell.gt1) : null;
      const t2 = cell.gt2 ? tMap.get(cell.gt2) : null;
      rows.push({
        height: 21,
        cells: {
          1: { v: rIdx + 1, s: 'tdCenter' },
          2: { v: formatRoomDisplay(rm.name), s: 'tdBoldCenter' },
          3: { v: t1 ? formatFullName(t1.ho, t1.ten) : '', s: 'tdLeft' },
          4: { v: t1 ? t1.subject : '', s: 'tdCenter' },
          5: { v: t2 ? formatFullName(t2.ho, t2.ten) : '', s: 'tdLeft' },
          6: { v: t2 ? t2.subject : '', s: 'tdCenter' },
        },
      });
    });

    // Extra summary rows for VP / GS / GT3
    const extraBlocks = [];
    if (gs.length > 0) {
      extraBlocks.push({
        label: 'Giám sát hội đồng thi',
        list: gs.map((t) => `${formatFullName(t.ho, t.ten)} (${t.subject})`).join('; '),
      });
    }
    if (vp.length > 0) {
      extraBlocks.push({
        label: 'Trực Văn phòng (VP)',
        list: vp.map((t) => `${formatFullName(t.ho, t.ten)} (${t.subject})`).join('; '),
      });
    }
    if (gt3.length > 0) {
      extraBlocks.push({
        label: 'Giám thị 3 / Hành lang / Dự bị',
        list: gt3.map((t) => `${formatFullName(t.ho, t.ten)} (${t.subject})`).join('; '),
      });
    }

    if (extraBlocks.length > 0) {
      rows.push({ height: 10, cells: {} });
      extraBlocks.forEach((b) => {
        rows.push({
          height: 22,
          cells: {
            1: { v: b.label, s: 'tdBoldLeft' },
            3: { v: b.list, s: 'tdLeft' },
          },
        });
      });
    }

    const rAfterExtras = rows.length + 1;
    rows.push({ height: 14, cells: {} });
    rows.push({
      height: 22,
      cells: {
        1: { v: 'THƯ KÝ HỘI ĐỒNG', s: 'signTitle' },
        4: { v: 'CHỦ TỊCH HỘI ĐỒNG COI THI', s: 'signTitle' },
      },
    });

    const merges = ['A1:F1', 'A2:F2', 'A3:F3', 'A4:F4', 'A5:C5', 'D5:F5'];
    // Merge extra rows
    let extraRowPtr = 7 + rooms.length + 1;
    if (extraBlocks.length > 0) {
      extraBlocks.forEach(() => {
        merges.push(`A${extraRowPtr}:B${extraRowPtr}`, `C${extraRowPtr}:F${extraRowPtr}`);
        extraRowPtr++;
      });
    }
    const sigRow = rAfterExtras + 1;
    merges.push(`A${sigRow}:C${sigRow}`, `D${sigRow}:F${sigRow}`);

    sheets.push({
      name: `${sess.code || `B${idx + 1}`}_${sess.subject}`,
      cols: [
        { width: 6 },
        { width: 15 },
        { width: 28 },
        { width: 13 },
        { width: 28 },
        { width: 13 },
      ],
      rows,
      merges,
      pageSetup: { orientation: 'landscape' },
      printTitles: '$1:$6',
    });
  });

  // Final summary sheet: TONG_HOP_THEO_GV
  const audit = auditSchedule(council, schedule);
  const sumRows = [
    { height: 22, cells: { 1: { v: `BẢNG TỔNG HỢP PHÂN CÔNG THEO GIÁO VIÊN - ${council.name}`, s: 'title' } } },
    { height: 18, cells: { 1: { v: `${council.cohortTitle || ''} | Năm học ${council.schoolYear || ''}`, s: 'subtitle' } } },
    {
      height: 28,
      cells: {
        1: { v: 'TT', s: 'th' },
        2: { v: 'HỌ VÀ TÊN', s: 'th' },
        3: { v: 'MÔN DẠY', s: 'th' },
        ...Object.fromEntries(
          sessions.map((s, i) => [4 + i, { v: `${s.subject}\n(${s.date || s.code})`, s: 'th' }])
        ),
        [4 + sessions.length]: { v: 'GT1', s: 'th' },
        [5 + sessions.length]: { v: 'GT2', s: 'th' },
        [6 + sessions.length]: { v: 'GT3/VP/GS', s: 'th' },
      },
    },
  ];

  (council.teachers || []).forEach((t, idx) => {
    const st = audit.teacherStats[t.id] || {};
    const cells = {
      1: { v: idx + 1, s: 'tdCenter' },
      2: { v: formatFullName(t.ho, t.ten), s: 'tdLeft' },
      3: { v: t.subject, s: 'tdCenter' },
    };
    sessions.forEach((s, sIdx) => {
      const info = st.roomsBySession?.[s.id];
      let label = '—';
      if (info) {
        if (info.role === 'GT1' || info.role === 'GT2') {
          label = `${formatShortRoom(info.roomName)} (${info.role})`;
        } else {
          label = info.role;
        }
      }
      cells[4 + sIdx] = { v: label, s: 'tdCenter' };
    });
    cells[4 + sessions.length] = { v: st.gt1Count || 0, s: 'tdCenter' };
    cells[5 + sessions.length] = { v: st.gt2Count || 0, s: 'tdCenter' };
    cells[6 + sessions.length] = {
      v: (st.gt3Count || 0) + (st.vpCount || 0) + (st.gsCount || 0),
      s: 'tdCenter',
    };
    sumRows.push({ height: 21, cells });
  });

  const lastColLetter = colIndexToLetters(6 + sessions.length);
  sheets.push({
    name: 'TONG_HOP_THEO_GV',
    cols: [
      { width: 6 },
      { width: 28 },
      { width: 12 },
      ...sessions.map(() => ({ width: 18 })),
      { width: 8 },
      { width: 8 },
      { width: 11 },
    ],
    rows: sumRows,
    merges: [`A1:${lastColLetter}1`, `A2:${lastColLetter}2`],
    pageSetup: { orientation: 'landscape' },
    printTitles: '$1:$3',
  });

  return writeStyledXlsx({ sheets });
}

// ============================================================================
// FILE 1B: DANH SÁCH GIÁM THỊ ĐÍNH KÈM QUYẾT ĐỊNH (Mẫu DS GIÁM THỊ COI THI_HK1.xlsx)
// ============================================================================
export async function buildFile1B_DecisionRosterXlsx(council, appMeta, schedule = null) {
  const sessions = council.sessions || [];
  const { teachers, effectiveMarks } = getEffectiveFile1BRoster(council, schedule);
  const hdrMeta = splitHeaderAndSchoolYear(council);
  const org = getOrgHeader(appMeta);
  const totalCols = Math.max(6, 4 + sessions.length + 1); // A..D + sessions + GHI CHÚ
  const lastCol = colIndexToLetters(totalCols);
  const rightHdrStart = Math.min(5, totalCols - 2);
  const rightHdrCol = colIndexToLetters(rightHdrStart);
  const leftHdrEndCol = colIndexToLetters(rightHdrStart - 1);

  const rows = [
    {
      height: 18,
      cells: {
        1: { v: org.line1, s: 'orgName' },
        [rightHdrStart]: { v: 'CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM', s: 'quocHieu' },
      },
    },
    {
      height: 18,
      cells: {
        1: { v: org.line2, s: 'quocHieu' },
        [rightHdrStart]: { v: 'Độc lập - Tự do - Hạnh phúc', s: 'tieuNgu' },
      },
    },
    {
      height: 18,
      cells: {
        1: { v: org.line3, s: 'quocHieu' },
      },
    },
    { height: 8, cells: {} },
    { height: 22, cells: { 1: { v: council.examTitle || 'DANH SÁCH GIÁM THỊ COI THI', s: 'title' } } },
    { height: 20, cells: { 1: { v: `${hdrMeta.cleanCohort} - ${hdrMeta.schoolYearLine}`, s: 'subtitle' } } },
    { height: 18, cells: { 1: { v: council.decisionText || '', s: 'meta' } } },
    // Row 8..12: 5-row header matching DS GIÁM THỊ COI THI_HK1.xlsx
    {
      height: 19,
      cells: {
        1: { v: 'SỐ', s: 'th' },
        2: { v: 'HỌ', s: 'th' },
        3: { v: 'TÊN', s: 'th' },
        4: { v: 'MÔN', s: 'th' },
        5: { v: 'NGÀY COI KIỂM TRA', s: 'th' },
        [totalCols]: { v: 'GHI', s: 'th' },
      },
    },
    {
      height: 19,
      cells: {
        ...Object.fromEntries(sessions.map((s, i) => [5 + i, { v: s.weekday || '', s: 'th' }])),
      },
    },
    {
      height: 19,
      cells: {
        1: { v: 'TT', s: 'th' },
        ...Object.fromEntries(sessions.map((s, i) => [5 + i, { v: s.date || '', s: 'th' }])),
        [totalCols]: { v: 'CHÚ', s: 'th' },
      },
    },
    {
      height: 22,
      cells: {
        4: { v: 'DẠY', s: 'th' },
        ...Object.fromEntries(sessions.map((s, i) => [5 + i, { v: s.subject || '', s: 'th' }])),
      },
    },
    {
      height: 19,
      cells: {
        ...Object.fromEntries(sessions.map((s, i) => [5 + i, { v: s.duration || '', s: 'th' }])),
      },
    },
    // Row 13: Session time info
    {
      height: 20,
      cells: {
        1: { v: council.sessionTimeInfo || '* BUỔI SÁNG: (Bắt đầu từ: 7g00)', s: 'metaLeft' },
      },
    },
  ];

  const merges = [
    `A1:${leftHdrEndCol}1`,
    `${rightHdrCol}1:${lastCol}1`,
    `A2:${leftHdrEndCol}2`,
    `${rightHdrCol}2:${lastCol}2`,
    `A3:${leftHdrEndCol}3`,
    `A5:${lastCol}5`,
    `A6:${lastCol}6`,
    `A7:${lastCol}7`,
    'A8:A9',
    'A10:A12',
    'B8:B12',
    'C8:C12',
    'D8:D10',
    'D11:D12',
    `E8:${colIndexToLetters(4 + sessions.length)}8`,
    `${lastCol}8:${lastCol}9`,
    `${lastCol}10:${lastCol}12`,
    `A13:${lastCol}13`,
  ];

  // Merge consecutive sessions that share the exact same weekday & date in rows 9 and 10
  let grpStart = 0;
  while (grpStart < sessions.length) {
    let grpEnd = grpStart;
    while (
      grpEnd + 1 < sessions.length &&
      (sessions[grpEnd + 1].date || '') === (sessions[grpStart].date || '') &&
      (sessions[grpEnd + 1].weekday || '') === (sessions[grpStart].weekday || '') &&
      (sessions[grpStart].date || sessions[grpStart].weekday)
    ) {
      grpEnd++;
    }
    if (grpEnd > grpStart) {
      const c1 = colIndexToLetters(5 + grpStart);
      const c2 = colIndexToLetters(5 + grpEnd);
      merges.push(`${c1}9:${c2}9`, `${c1}10:${c2}10`);
    }
    grpStart = grpEnd + 1;
  }

  const firstTeacherRow = 14;
  teachers.forEach((t, idx) => {
    const rNum = firstTeacherRow + idx;
    const isAllGS =
      sessions.length > 0 &&
      sessions.every((s) => (effectiveMarks[t.id]?.[s.id] || '') === 'GS');

    const cells = {
      1: { v: idx + 1, s: 'tdCenter' },
      2: { v: t.ho, s: 'tdLeft' },
      3: { v: t.ten, s: 'tdLeft' },
      4: { v: t.subject, s: 'tdCenter' },
    };

    if (isAllGS) {
      cells[5] = {
        v: `GIÁM SÁT HỘI ĐỒNG THI ${hdrMeta.cleanCohort || council.name}`.toUpperCase(),
        s: 'tdBanner',
      };
      if (sessions.length > 1) {
        merges.push(`E${rNum}:${colIndexToLetters(4 + sessions.length)}${rNum}`);
      }
    } else {
      sessions.forEach((s, sIdx) => {
        const mk = effectiveMarks[t.id]?.[s.id] || '';
        cells[5 + sIdx] = {
          v: mk === 'GS' ? 'GS' : mk,
          s: mk === 'VP' || mk === 'GS' ? 'tdBoldCenter' : 'tdCenter',
        };
      });
    }
    cells[totalCols] = { v: t.note || '', s: 'tdLeft' };
    rows.push({ height: 20, cells });
  });

  const lastTeacherRow = teachers.length > 0 ? firstTeacherRow + teachers.length - 1 : firstTeacherRow - 1;
  const totalStartRow = firstTeacherRow + teachers.length;

  // Compute total student count across council rooms
  const totalStudents = (council.rooms || []).reduce((sum, r) => sum + (Number(r.studentCount) || 0), 0);

  // TỔNG CỘNG (3 rows: Số HS, Phòng thi, Giám thị)
  rows.push({
    height: 20,
    cells: {
      1: { v: 'TỔNG CỘNG', s: 'totalLabel' },
      3: { v: 'Số HS', s: 'totalLabel' },
      ...Object.fromEntries(sessions.map((s, i) => {
        const actRooms = getSessionActiveRooms(council, s);
        const hs = actRooms.reduce((sum, r) => sum + (Number(r.studentCount) || 0), 0) || totalStudents;
        return [5 + i, { v: hs, s: 'totalNum' }];
      })),
      [totalCols]: { v: '', s: 'totalNum' },
    },
  });

  rows.push({
    height: 20,
    cells: {
      3: { v: 'Phòng thi', s: 'totalLabel' },
      ...Object.fromEntries(sessions.map((s, i) => [5 + i, { v: getSessionActiveRooms(council, s).length, s: 'totalNum' }])),
      [totalCols]: { v: '', s: 'totalNum' },
    },
  });

  rows.push({
    height: 20,
    cells: {
      3: { v: 'Giám thị', s: 'totalLabel' },
      ...Object.fromEntries(
        sessions.map((s, i) => {
          const colL = colIndexToLetters(5 + i);
          const xCount = teachers.filter((t) => (effectiveMarks[t.id]?.[s.id] || '') === 'x').length;
          return [
            5 + i,
            teachers.length > 0
              ? {
                  f: `COUNTIF(${colL}${firstTeacherRow}:${colL}${lastTeacherRow},"x")`,
                  v: xCount,
                  s: 'totalNum',
                }
              : { v: 0, s: 'totalNum' },
          ];
        })
      ),
      [totalCols]: { v: '', s: 'totalNum' },
    },
  });

  merges.push(
    `A${totalStartRow}:B${totalStartRow + 2}`,
    `C${totalStartRow}:D${totalStartRow}`,
    `C${totalStartRow + 1}:D${totalStartRow + 1}`,
    `C${totalStartRow + 2}:D${totalStartRow + 2}`
  );

  rows.push({
    height: 18,
    cells: { 2: { v: '* Lưu ý :', s: 'note' } },
  });
  rows.push({
    height: 18,
    cells: { 2: { v: `   ${council.arrivalNote || '- Giám thị có mặt đúng giờ quy định'}`, s: 'note' } },
  });

  return writeStyledXlsx({
    sheets: [
      {
        name: council.name || 'DS_GIAM_THI',
        cols: [
          { width: 6 },
          { width: 22 },
          { width: 13 },
          { width: 10 },
          ...sessions.map(() => ({ width: 12 })),
          { width: 20 },
        ],
        rows,
        merges,
        pageSetup: { orientation: 'landscape' },
        printTitles: '$1:$12',
      },
    ],
  });
}

// ============================================================================
// FILE 2: BIÊN BẢN GIAO NHẬN ĐỀ THI (Giám thị 1 ký nhận đề - A4 Dọc)
// ============================================================================
export async function buildFile2_ExamPaperReceiptXlsx(council, schedule, appMeta) {
  const tMap = buildTeacherMap(council);
  const sessions = council.sessions || [];
  const extra = Number(appMeta.extraPapersPerRoom) || 0;
  const hdrMeta = splitHeaderAndSchoolYear(council);
  const sheets = [];

  sessions.forEach((sess, idx) => {
    const rooms = getSessionActiveRooms(council, sess);
    const sessAssign = schedule?.sessions?.[sess.id] || { rooms: {} };

    const rows = [
      { height: 18, cells: { 1: { v: 'CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM', s: 'quocHieu' } } },
      { height: 18, cells: { 1: { v: 'Độc lập - Tự do - Hạnh phúc', s: 'tieuNgu' } } },
      { height: 14, cells: { 1: { v: '-----', s: 'orgName' } } },
      { height: 20, cells: { 1: { v: hdrMeta.headerLine, s: 'subtitle' } } },
      { height: 19, cells: { 1: { v: hdrMeta.schoolYearLine, s: 'subtitle' } } },
      { height: 24, cells: { 1: { v: 'BIÊN BẢN GIAO NHẬN ĐỀ THI', s: 'title' } } },
      { height: 8, cells: {} },
      {
        height: 19,
        cells: {
          4: { v: `Tổng số phòng thi: ${rooms.length}`, s: 'metaRight' },
        },
      },
      {
        height: 20,
        cells: {
          1: { v: `- Ngày thi: ${sessionDateLabel(sess)}`, s: 'metaLeft' },
          4: { v: `- Môn thi: ${sess.subject}`, s: 'metaRight' },
        },
      },
      {
        height: 26,
        cells: {
          1: { v: 'TT', s: 'th' },
          2: { v: 'PHÒNG THI', s: 'th' },
          3: { v: 'SỐ ĐỀ THI', s: 'th' },
          4: { v: 'Họ và tên giám thị 1', s: 'th' },
          5: { v: 'KÝ NHẬN', s: 'th' },
        },
      },
    ];

    let totalPapers = 0;
    const firstDataRow = 11;
    rooms.forEach((rm, rIdx) => {
      const cell = sessAssign.rooms?.[rm.id] || {};
      const t1 = cell.gt1 ? tMap.get(cell.gt1) : null;
      const cnt = (Number(rm.studentCount) || 0) + extra;
      totalPapers += cnt;
      rows.push({
        height: 26,
        cells: {
          1: { v: rIdx + 1, s: 'tdCenter' },
          2: { v: formatRoomDisplay(rm.name), s: 'tdCenter' },
          3: { v: cnt, s: 'tdCenter' },
          4: { v: t1 ? formatFullName(t1.ho, t1.ten) : '', s: 'tdLeft' },
          5: { v: '', s: 'tdCenter' },
        },
      });
    });

    const lastDataRow = firstDataRow + Math.max(0, rooms.length - 1);
    rows.push({
      height: 24,
      cells: {
        1: { v: 'TỔNG CỘNG', s: 'totalLabel' },
        3: { f: `SUM(C${firstDataRow}:C${lastDataRow})`, v: totalPapers, s: 'totalNum' },
        4: { v: '', s: 'totalLabel' },
        5: { v: '', s: 'totalLabel' },
      },
    });
    const totalRow = rows.length;

    rows.push({ height: 14, cells: {} });
    rows.push({
      height: 22,
      cells: {
        1: { v: 'THƯ KÝ HỘI ĐỒNG', s: 'signTitle' },
        4: { v: 'CHỦ TỊCH HỘI ĐỒNG COI THI', s: 'signTitle' },
      },
    });
    const sigRow = rows.length;

    sheets.push({
      name: `${sess.code || `B${idx + 1}`}_${sess.subject}`,
      cols: [
        { width: 6 },
        { width: 15 },
        { width: 13 },
        { width: 34 },
        { width: 22 },
      ],
      rows,
      merges: [
        'A1:E1',
        'A2:E2',
        'A3:E3',
        'A4:E4',
        'A5:E5',
        'A6:E6',
        'D8:E8',
        'A9:C9',
        'D9:E9',
        `A${totalRow}:B${totalRow}`,
        `A${sigRow}:C${sigRow}`,
        `D${sigRow}:E${sigRow}`,
      ],
      pageSetup: { orientation: 'portrait' },
      printTitles: '$1:$10',
    });
  });

  return writeStyledXlsx({ sheets });
}

// ============================================================================
// FILE 3: BIÊN BẢN GIAO NHẬN BÀI THI (File thu bài - A4 Ngang, header 3 tầng)
// ============================================================================
export async function buildFile3_PaperCollectionXlsx(council, schedule, appMeta) {
  const tMap = buildTeacherMap(council);
  const sessions = council.sessions || [];
  const sheets = [];

  sessions.forEach((sess, idx) => {
    const rooms = getSessionActiveRooms(council, sess);
    const sessAssign = schedule?.sessions?.[sess.id] || { rooms: {} };

    // Columns 1..14 (A..N):
    // 1: TT | 2: Phòng thi số | 3: Đăng ký | 4: Vắng (ghi SBD) | 5: Dự thi
    // 6: Phạm nội quy | 7: Thất lạc | 8: Đã nộp | 9: Số tờ
    // 10: GT1 Họ tên | 11: GT1 Chữ ký | 12: GT2 Họ tên | 13: GT2 Chữ ký | 14: Ghi chú
    const rows = [
      { height: 18, cells: { 1: { v: 'CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM', s: 'quocHieu' } } },
      { height: 18, cells: { 1: { v: 'Độc lập - Tự do - Hạnh phúc', s: 'tieuNgu' } } },
      { height: 14, cells: { 1: { v: '-----', s: 'orgName' } } },
      { height: 20, cells: { 1: { v: `${council.examTitle || 'HỘI ĐỒNG COI KIỂM TRA'} - ${council.cohortTitle || council.name}`, s: 'subtitle' } } },
      { height: 24, cells: { 1: { v: 'BIÊN BẢN GIAO NHẬN BÀI THI TẠI PHÒNG HỘI ĐỒNG THI', s: 'title' } } },
      { height: 20, cells: { 1: { v: `- Ngày thi: ${sessionDateLabel(sess)}     - Môn thi: ${sess.subject}`, s: 'meta' } } },
      {
        height: 22,
        cells: {
          1: { v: 'TT', s: 'th' },
          2: { v: 'Phòng thi số', s: 'th' },
          3: { v: 'Số thí sinh', s: 'th' },
          6: { v: 'Số bài thi', s: 'th' },
          9: { v: 'Số tờ', s: 'th' },
          10: { v: 'HỌ TÊN VÀ CHỮ KÝ GIÁM THỊ GIAO BÀI THI', s: 'th' },
          14: { v: 'GHI CHÚ', s: 'th' },
        },
      },
      {
        height: 22,
        cells: {
          3: { v: 'Đăng ký', s: 'th' },
          4: { v: 'Vắng (ghi SBD)', s: 'th' },
          5: { v: 'Dự thi', s: 'th' },
          6: { v: 'Phạm nội quy', s: 'th' },
          7: { v: 'Thất lạc', s: 'th' },
          8: { v: 'Đã nộp', s: 'th' },
          10: { v: 'GIÁM THỊ 1', s: 'th' },
          12: { v: 'GIÁM THỊ 2', s: 'th' },
        },
      },
      {
        height: 20,
        cells: {
          10: { v: 'Họ và tên', s: 'th' },
          11: { v: 'Chữ ký', s: 'th' },
          12: { v: 'Họ và tên', s: 'th' },
          13: { v: 'Chữ ký', s: 'th' },
        },
      },
    ];

    let totalStudents = 0;
    const firstDataRow = 10;
    rooms.forEach((rm, rIdx) => {
      const cell = sessAssign.rooms?.[rm.id] || {};
      const t1 = cell.gt1 ? tMap.get(cell.gt1) : null;
      const t2 = cell.gt2 ? tMap.get(cell.gt2) : null;
      const cnt = Number(rm.studentCount) || 0;
      totalStudents += cnt;

      rows.push({
        height: 26,
        cells: {
          1: { v: rIdx + 1, s: 'tdCenter' },
          2: { v: formatShortRoom(rm.name), s: 'tdCenter' },
          3: { v: cnt, s: 'tdCenter' },
          4: { v: '', s: 'tdCenter' },
          5: { v: '', s: 'tdCenter' },
          6: { v: '', s: 'tdCenter' },
          7: { v: '', s: 'tdCenter' },
          8: { v: '', s: 'tdCenter' },
          9: { v: '', s: 'tdCenter' },
          10: { v: t1 ? formatFullName(t1.ho, t1.ten) : '', s: 'tdLeft' },
          11: { v: '', s: 'tdCenter' },
          12: { v: t2 ? formatFullName(t2.ho, t2.ten) : '', s: 'tdLeft' },
          13: { v: '', s: 'tdCenter' },
          14: { v: '', s: 'tdLeft' },
        },
      });
    });

    const lastDataRow = firstDataRow + Math.max(0, rooms.length - 1);
    rows.push({
      height: 24,
      cells: {
        1: { v: 'TỔNG CỘNG', s: 'totalLabel' },
        3: { f: `SUM(C${firstDataRow}:C${lastDataRow})`, v: totalStudents, s: 'totalNum' },
        4: { v: '', s: 'totalLabel' },
        5: { f: `SUM(E${firstDataRow}:E${lastDataRow})`, s: 'totalNum' },
        6: { f: `SUM(F${firstDataRow}:F${lastDataRow})`, s: 'totalNum' },
        7: { f: `SUM(G${firstDataRow}:G${lastDataRow})`, s: 'totalNum' },
        8: { f: `SUM(H${firstDataRow}:H${lastDataRow})`, s: 'totalNum' },
        9: { f: `SUM(I${firstDataRow}:I${lastDataRow})`, s: 'totalNum' },
        10: { v: '', s: 'totalLabel' },
        11: { v: '', s: 'totalLabel' },
        12: { v: '', s: 'totalLabel' },
        13: { v: '', s: 'totalLabel' },
        14: { v: '', s: 'totalLabel' },
      },
    });
    const totalRow = rows.length;

    rows.push({ height: 14, cells: {} });
    rows.push({
      height: 22,
      cells: {
        2: { v: 'THƯ KÝ HỘI ĐỒNG', s: 'signTitle' },
        10: { v: 'CHỦ TỊCH HỘI ĐỒNG COI KIỂM TRA', s: 'signTitle' },
      },
    });
    const sigRow = rows.length;

    sheets.push({
      name: `${sess.code || `B${idx + 1}`}_${sess.subject}`,
      cols: [
        { width: 5 },
        { width: 11 },
        { width: 8 },
        { width: 11 },
        { width: 8 },
        { width: 8 },
        { width: 8 },
        { width: 8 },
        { width: 8 },
        { width: 25 },
        { width: 10 },
        { width: 25 },
        { width: 10 },
        { width: 11 },
      ],
      rows,
      merges: [
        'A1:N1',
        'A2:N2',
        'A3:N3',
        'A4:N4',
        'A5:N5',
        'A6:N6',
        'A7:A9',
        'B7:B9',
        'C7:E7',
        'C8:C9',
        'D8:D9',
        'E8:E9',
        'F7:H7',
        'F8:F9',
        'G8:G9',
        'H8:H9',
        'I7:I9',
        'J7:M7',
        'J8:K8',
        'L8:M8',
        'N7:N9',
        `A${totalRow}:B${totalRow}`,
        `B${sigRow}:F${sigRow}`,
        `J${sigRow}:N${sigRow}`,
      ],
      pageSetup: { orientation: 'landscape' },
      printTitles: '$1:$9',
    });
  });

  return writeStyledXlsx({ sheets });
}

// ============================================================================
// FILE 4: BẢNG ĐIỂM DANH THÍ SINH CÁC PHÒNG THI (A4 Ngang, header 3 tầng)
// ============================================================================
export async function buildFile4_AttendanceXlsx(council, schedule, appMeta) {
  const tMap = buildTeacherMap(council);
  const sessions = council.sessions || [];
  const sheets = [];

  sessions.forEach((sess, idx) => {
    const rooms = getSessionActiveRooms(council, sess);
    const sessAssign = schedule?.sessions?.[sess.id] || { rooms: {} };

    // Columns 1..9 (A..I):
    // 1: TT | 2: Phòng thi số | 3: Ghi tên + Lớp | 4: Vắng | 5: Dự thi
    // 6: GT1 Họ tên | 7: GT1 Chữ ký | 8: GT2 Họ tên | 9: GT2 Chữ ký
    const rows = [
      { height: 18, cells: { 1: { v: 'CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM', s: 'quocHieu' } } },
      { height: 18, cells: { 1: { v: 'Độc lập - Tự do - Hạnh phúc', s: 'tieuNgu' } } },
      { height: 14, cells: { 1: { v: '-----', s: 'orgName' } } },
      { height: 20, cells: { 1: { v: `${council.examTitle || 'HỘI ĐỒNG COI KIỂM TRA'} - ${council.cohortTitle || council.name}`, s: 'subtitle' } } },
      { height: 24, cells: { 1: { v: 'BẢNG ĐIỂM DANH THÍ SINH CÁC PHÒNG THI', s: 'title' } } },
      { height: 20, cells: { 1: { v: `- Ngày thi: ${sessionDateLabel(sess)}     - Môn thi: ${sess.subject}`, s: 'meta' } } },
      {
        height: 22,
        cells: {
          1: { v: 'TT', s: 'th' },
          2: { v: 'Phòng thi số', s: 'th' },
          3: { v: 'Số thí sinh', s: 'th' },
          6: { v: 'HỌ TÊN VÀ CHỮ KÝ GIÁM THỊ', s: 'th' },
        },
      },
      {
        height: 22,
        cells: {
          3: { v: 'Ghi tên + Lớp', s: 'th' },
          4: { v: 'Vắng', s: 'th' },
          5: { v: 'Dự thi', s: 'th' },
          6: { v: 'GIÁM THỊ 1', s: 'th' },
          8: { v: 'GIÁM THỊ 2', s: 'th' },
        },
      },
      {
        height: 20,
        cells: {
          6: { v: 'Họ và tên', s: 'th' },
          7: { v: 'Chữ ký', s: 'th' },
          8: { v: 'Họ và tên', s: 'th' },
          9: { v: 'Chữ ký', s: 'th' },
        },
      },
    ];

    rooms.forEach((rm, rIdx) => {
      const cell = sessAssign.rooms?.[rm.id] || {};
      const t1 = cell.gt1 ? tMap.get(cell.gt1) : null;
      const t2 = cell.gt2 ? tMap.get(cell.gt2) : null;
      rows.push({
        height: 26,
        cells: {
          1: { v: rIdx + 1, s: 'tdCenter' },
          2: { v: formatRoomDisplay(rm.name), s: 'tdCenter' },
          3: { v: '', s: 'tdLeft' },
          4: { v: '', s: 'tdCenter' },
          5: { v: '', s: 'tdCenter' },
          6: { v: t1 ? formatFullName(t1.ho, t1.ten) : '', s: 'tdLeft' },
          7: { v: '', s: 'tdCenter' },
          8: { v: t2 ? formatFullName(t2.ho, t2.ten) : '', s: 'tdLeft' },
          9: { v: '', s: 'tdCenter' },
        },
      });
    });

    const firstDataRow = 10;
    const lastDataRow = firstDataRow + Math.max(0, rooms.length - 1);
    rows.push({
      height: 24,
      cells: {
        1: { v: 'TỔNG CỘNG', s: 'totalLabel' },
        3: { v: '', s: 'totalLabel' },
        4: { f: `SUM(D${firstDataRow}:D${lastDataRow})`, s: 'totalNum' },
        5: { f: `SUM(E${firstDataRow}:E${lastDataRow})`, s: 'totalNum' },
        6: { v: '', s: 'totalLabel' },
        7: { v: '', s: 'totalLabel' },
        8: { v: '', s: 'totalLabel' },
        9: { v: '', s: 'totalLabel' },
      },
    });
    const totalRow = rows.length;

    rows.push({ height: 14, cells: {} });
    rows.push({
      height: 22,
      cells: {
        2: { v: 'THƯ KÝ HỘI ĐỒNG', s: 'signTitle' },
        6: { v: 'CHỦ TỊCH HỘI ĐỒNG THI', s: 'signTitle' },
      },
    });
    const sigRow = rows.length;

    sheets.push({
      name: `${sess.code || `B${idx + 1}`}_${sess.subject}`,
      cols: [
        { width: 5 },
        { width: 12 },
        { width: 48 },
        { width: 9 },
        { width: 9 },
        { width: 26 },
        { width: 11 },
        { width: 26 },
        { width: 11 },
      ],
      rows,
      merges: [
        'A1:I1',
        'A2:I2',
        'A3:I3',
        'A4:I4',
        'A5:I5',
        'A6:I6',
        'A7:A9',
        'B7:B9',
        'C7:E7',
        'C8:C9',
        'D8:D9',
        'E8:E9',
        'F7:I7',
        'F8:G8',
        'H8:I8',
        `A${totalRow}:B${totalRow}`,
        `B${sigRow}:D${sigRow}`,
        `F${sigRow}:I${sigRow}`,
      ],
      pageSetup: { orientation: 'landscape' },
      printTitles: '$1:$9',
    });
  });

  return writeStyledXlsx({ sheets });
}

export async function buildAllFilesZip(council, schedule, appMeta) {
  const slug = safeFilePart(council.name);
  const [f1a, f1b, f2, f3, f4] = await Promise.all([
    buildFile1A_AssignmentXlsx(council, schedule, appMeta),
    buildFile1B_DecisionRosterXlsx(council, appMeta, schedule),
    buildFile2_ExamPaperReceiptXlsx(council, schedule, appMeta),
    buildFile3_PaperCollectionXlsx(council, schedule, appMeta),
    buildFile4_AttendanceXlsx(council, schedule, appMeta),
  ]);

  return createZip([
    { name: `1A_DS_Phan_Cong_Giam_Thi_${slug}.xlsx`, data: f1a },
    { name: `1B_DS_Giam_Thi_Quyet_Dinh_${slug}.xlsx`, data: f1b },
    { name: `2_Bien_Ban_Giao_Nhan_De_Thi_${slug}.xlsx`, data: f2 },
    { name: `3_Bien_Ban_Thu_Bai_Thi_${slug}.xlsx`, data: f3 },
    { name: `4_Bang_Diem_Danh_Phong_Thi_${slug}.xlsx`, data: f4 },
  ]);
}

export function getExportFilenames(council) {
  const slug = safeFilePart(council.name);
  return {
    f1a: `1A_DS_Phan_Cong_Giam_Thi_${slug}.xlsx`,
    f1b: `1B_DS_Giam_Thi_Quyet_Dinh_${slug}.xlsx`,
    f2: `2_Bien_Ban_Giao_Nhan_De_Thi_${slug}.xlsx`,
    f3: `3_Bien_Ban_Thu_Bai_Thi_${slug}.xlsx`,
    f4: `4_Bang_Diem_Danh_Phong_Thi_${slug}.xlsx`,
    zip: `Tron_Bo_Ho_So_Coi_Thi_${slug}.zip`,
  };
}

// ============================================================================
// PRINT-READY HTML PREVIEW RENDERER (A4 Portrait / Landscape)
// ============================================================================
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function getDocOrientation(docType) {
  return docType === 'f2' ? 'portrait' : 'landscape';
}

export function renderPreviewHtml(docType, sessionIdOrAll, council, schedule, appMeta) {
  const tMap = buildTeacherMap(council);
  const sessions = council.sessions || [];
  const selectedSessions =
    sessionIdOrAll === 'ALL'
      ? sessions
      : sessions.filter((s) => s.id === sessionIdOrAll);

  const org = getOrgHeader(appMeta);

  if (docType === 'f1b') {
    const { teachers, effectiveMarks } = getEffectiveFile1BRoster(council, schedule);
    const hdrMeta = splitHeaderAndSchoolYear(council);

    // Group consecutive sessions with same weekday+date
    const dateGroups = [];
    let i = 0;
    while (i < sessions.length) {
      let j = i;
      while (
        j + 1 < sessions.length &&
        (sessions[j + 1].date || '') === (sessions[i].date || '') &&
        (sessions[j + 1].weekday || '') === (sessions[i].weekday || '') &&
        (sessions[i].date || sessions[i].weekday)
      ) {
        j++;
      }
      dateGroups.push({
        weekday: sessions[i].weekday || '',
        date: sessions[i].date || '',
        span: j - i + 1,
      });
      i = j + 1;
    }

    const totalStudents = (council.rooms || []).reduce((s, r) => s + (Number(r.studentCount) || 0), 0);

    return `
      <div class="a4-sheet landscape">
        <div class="doc-header-split">
          <div class="doc-org">
            ${org.line1 ? `<div>${esc(org.line1)}</div>` : ''}
            ${org.line2 ? `<div><strong>${esc(org.line2)}</strong></div>` : ''}
            ${org.line3 ? `<div><strong>${esc(org.line3)}</strong></div>` : ''}
          </div>
          <div class="doc-quoc-hieu">
            <div><strong>CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM</strong></div>
            <div class="doc-tieu-ngu">Độc lập - Tự do - Hạnh phúc</div>
          </div>
        </div>
        <div class="doc-main-title">${esc(council.examTitle || 'DANH SÁCH GIÁM THỊ COI THI')}</div>
        <div class="doc-sub-title">${esc(hdrMeta.cleanCohort)} - ${esc(hdrMeta.schoolYearLine)}</div>
        <div class="doc-decision">${esc(council.decisionText)}</div>
        <table class="doc-table compact">
          <thead>
            <tr>
              <th rowspan="2" style="width:36px">SỐ</th>
              <th rowspan="5" style="min-width:140px">HỌ</th>
              <th rowspan="5" style="min-width:75px">TÊN</th>
              <th rowspan="3" style="width:68px">MÔN</th>
              <th colspan="${Math.max(1, sessions.length)}">NGÀY COI KIỂM TRA</th>
              <th rowspan="2" style="min-width:90px">GHI</th>
            </tr>
            <tr>
              ${dateGroups.map((g) => `<th colspan="${g.span}">${esc(g.weekday)}</th>`).join('')}
            </tr>
            <tr>
              <th rowspan="3">TT</th>
              ${dateGroups.map((g) => `<th colspan="${g.span}">${esc(g.date)}</th>`).join('')}
              <th rowspan="3">CHÚ</th>
            </tr>
            <tr>
              <th rowspan="2">DẠY</th>
              ${sessions.map((s) => `<th>${esc(s.subject)}</th>`).join('')}
            </tr>
            <tr>
              ${sessions.map((s) => `<th>${esc(s.duration || '')}</th>`).join('')}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td colspan="${5 + sessions.length}" class="doc-time-banner">${esc(council.sessionTimeInfo)}</td>
            </tr>
            ${teachers
              .map((t, idx) => {
                const isAllGS = sessions.length > 0 && sessions.every((s) => (effectiveMarks[t.id]?.[s.id] || '') === 'GS');
                return `<tr>
                  <td class="c">${idx + 1}</td>
                  <td>${esc(t.ho)}</td>
                  <td>${esc(t.ten)}</td>
                  <td class="c">${esc(t.subject)}</td>
                  ${
                    isAllGS
                      ? `<td colspan="${sessions.length}" class="c gs-banner">GIÁM SÁT HỘI ĐỒNG THI ${esc(hdrMeta.cleanCohort || council.name)}</td>`
                      : sessions
                          .map((s) => {
                            const mk = effectiveMarks[t.id]?.[s.id] || '';
                            return `<td class="c ${mk === 'VP' || mk === 'GS' ? 'b' : ''}">${esc(mk)}</td>`;
                          })
                          .join('')
                  }
                  <td>${esc(t.note || '')}</td>
                </tr>`;
              })
              .join('')}
            <tr class="total-row">
              <td colspan="2" rowspan="3" class="c b">TỔNG CỘNG</td>
              <td colspan="2" class="c b">Số HS</td>
              ${sessions
                .map((s) => {
                  const hs =
                    getSessionActiveRooms(council, s).reduce((sum, r) => sum + (Number(r.studentCount) || 0), 0) ||
                    totalStudents;
                  return `<td class="c b">${hs}</td>`;
                })
                .join('')}
              <td></td>
            </tr>
            <tr class="total-row">
              <td colspan="2" class="c b">Phòng thi</td>
              ${sessions.map((s) => `<td class="c b">${getSessionActiveRooms(council, s).length}</td>`).join('')}
              <td></td>
            </tr>
            <tr class="total-row">
              <td colspan="2" class="c b">Giám thị</td>
              ${sessions
                .map((s) => {
                  const cnt = teachers.filter((t) => (effectiveMarks[t.id]?.[s.id] || '') === 'x').length;
                  return `<td class="c b">${cnt}</td>`;
                })
                .join('')}
              <td></td>
            </tr>
          </tbody>
        </table>
        <div class="doc-notes">
          <div><em>* Lưu ý:</em></div>
          <div><em>${esc(council.arrivalNote)}</em></div>
        </div>
      </div>
    `;
  }

  return selectedSessions
    .map((sess, idx) => {
      const rooms = getSessionActiveRooms(council, sess);
      const sessAssign = schedule?.sessions?.[sess.id] || { rooms: {}, gt3: [] };
      const extra = Number(appMeta.extraPapersPerRoom) || 0;

      if (docType === 'f1a') {
        const { vp, gs, gt3 } = getDutyLists(council, sess, schedule);
        return `
          <div class="a4-sheet landscape ${idx > 0 ? 'page-break' : ''}">
            <div class="doc-center-hdr">
              ${org.line1 ? `<div>${esc(org.line1)}</div>` : ''}
              <div><strong>${esc(org.combinedUnit || org.line1)}</strong></div>
              <div><strong>${esc(council.examTitle || 'HỘI ĐỒNG COI KIỂM TRA')} - ${esc(council.cohortTitle || council.name)}</strong></div>
              <div>NĂM HỌC ${esc(council.schoolYear)}</div>
            </div>
            <div class="doc-main-title">DANH SÁCH PHÂN CÔNG GIÁM THỊ BUỔI THI (${esc(sess.code)})</div>
            <div class="doc-meta-row">
              <span><strong>MÔN THI:</strong> ${esc(sess.subject)} ${sess.duration ? `(${esc(sess.duration)})` : ''}</span>
              <span><strong>Ngày thi:</strong> ${esc(sessionDateLabel(sess))} &nbsp;|&nbsp; <strong>Tổng số phòng:</strong> ${rooms.length}</span>
            </div>
            <table class="doc-table">
              <thead>
                <tr>
                  <th style="width:42px">TT</th>
                  <th style="width:110px">PHÒNG THI</th>
                  <th>GIÁM THỊ 1</th>
                  <th style="width:95px">MÔN DẠY</th>
                  <th>GIÁM THỊ 2</th>
                  <th style="width:95px">MÔN DẠY</th>
                </tr>
              </thead>
              <tbody>
                ${rooms
                  .map((rm, rIdx) => {
                    const c = sessAssign.rooms?.[rm.id] || {};
                    const t1 = c.gt1 ? tMap.get(c.gt1) : null;
                    const t2 = c.gt2 ? tMap.get(c.gt2) : null;
                    return `<tr>
                      <td class="c">${rIdx + 1}</td>
                      <td class="c b">${esc(formatRoomDisplay(rm.name))}</td>
                      <td>${t1 ? esc(formatFullName(t1.ho, t1.ten)) : ''}</td>
                      <td class="c">${t1 ? esc(t1.subject) : ''}</td>
                      <td>${t2 ? esc(formatFullName(t2.ho, t2.ten)) : ''}</td>
                      <td class="c">${t2 ? esc(t2.subject) : ''}</td>
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
            ${
              gs.length || vp.length || gt3.length
                ? `<div class="doc-extras">
                    ${gs.length ? `<div><strong>Giám sát hội đồng:</strong> ${gs.map((t) => `${esc(formatFullName(t.ho, t.ten))} (${esc(t.subject)})`).join('; ')}</div>` : ''}
                    ${vp.length ? `<div><strong>Trực Văn phòng (VP):</strong> ${vp.map((t) => `${esc(formatFullName(t.ho, t.ten))} (${esc(t.subject)})`).join('; ')}</div>` : ''}
                    ${gt3.length ? `<div><strong>Giám thị 3 / Hành lang / Dự bị:</strong> ${gt3.map((t) => `${esc(formatFullName(t.ho, t.ten))} (${esc(t.subject)})`).join('; ')}</div>` : ''}
                  </div>`
                : ''
            }
            <div class="doc-sign-row">
              <div><strong>THƯ KÝ HỘI ĐỒNG</strong></div>
              <div><strong>CHỦ TỊCH HỘI ĐỒNG COI THI</strong></div>
            </div>
          </div>
        `;
      }

      if (docType === 'f2') {
        const hdrMeta = splitHeaderAndSchoolYear(council);
        let total = 0;
        const rowsHtml = rooms
          .map((rm, rIdx) => {
            const c = sessAssign.rooms?.[rm.id] || {};
            const t1 = c.gt1 ? tMap.get(c.gt1) : null;
            const cnt = (Number(rm.studentCount) || 0) + extra;
            total += cnt;
            return `<tr class="sig-row">
              <td class="c">${rIdx + 1}</td>
              <td class="c">${esc(formatRoomDisplay(rm.name))}</td>
              <td class="c">${cnt}</td>
              <td>${t1 ? esc(formatFullName(t1.ho, t1.ten)) : ''}</td>
              <td></td>
            </tr>`;
          })
          .join('');
        return `
          <div class="a4-sheet portrait ${idx > 0 ? 'page-break' : ''}">
            <div class="doc-center-hdr">
              <div><strong>CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM</strong></div>
              <div class="doc-tieu-ngu"><strong>Độc lập - Tự do - Hạnh phúc</strong></div>
              <div>-----</div>
              <div><strong>${esc(hdrMeta.headerLine)}</strong></div>
              <div><strong>${esc(hdrMeta.schoolYearLine)}</strong></div>
            </div>
            <div class="doc-main-title">BIÊN BẢN GIAO NHẬN ĐỀ THI</div>
            <div class="doc-meta-row">
              <span><strong>- Ngày thi:</strong> ${esc(sessionDateLabel(sess))}</span>
              <span><strong>- Môn thi:</strong> ${esc(sess.subject)} &nbsp;|&nbsp; <strong>Số phòng:</strong> ${rooms.length}</span>
            </div>
            <table class="doc-table">
              <thead>
                <tr>
                  <th style="width:42px">TT</th>
                  <th style="width:110px">PHÒNG THI</th>
                  <th style="width:90px">SỐ ĐỀ THI</th>
                  <th>Họ và tên giám thị 1</th>
                  <th style="width:140px">KÝ NHẬN</th>
                </tr>
              </thead>
              <tbody>
                ${rowsHtml}
                <tr class="total-row">
                  <td colspan="2" class="c b">TỔNG CỘNG</td>
                  <td class="c b">${total}</td>
                  <td></td>
                  <td></td>
                </tr>
              </tbody>
            </table>
            <div class="doc-sign-row">
              <div><strong>THƯ KÝ HỘI ĐỒNG</strong></div>
              <div><strong>CHỦ TỊCH HỘI ĐỒNG COI THI</strong></div>
            </div>
          </div>
        `;
      }

      if (docType === 'f3') {
        let total = 0;
        const rowsHtml = rooms
          .map((rm, rIdx) => {
            const c = sessAssign.rooms?.[rm.id] || {};
            const t1 = c.gt1 ? tMap.get(c.gt1) : null;
            const t2 = c.gt2 ? tMap.get(c.gt2) : null;
            const cnt = Number(rm.studentCount) || 0;
            total += cnt;
            return `<tr class="sig-row">
              <td class="c">${rIdx + 1}</td>
              <td class="c">${esc(formatShortRoom(rm.name))}</td>
              <td class="c">${cnt}</td>
              <td></td><td></td><td></td><td></td><td></td><td></td>
              <td>${t1 ? esc(formatFullName(t1.ho, t1.ten)) : ''}</td>
              <td></td>
              <td>${t2 ? esc(formatFullName(t2.ho, t2.ten)) : ''}</td>
              <td></td>
              <td></td>
            </tr>`;
          })
          .join('');

        return `
          <div class="a4-sheet landscape ${idx > 0 ? 'page-break' : ''}">
            <div class="doc-center-hdr">
              <div><strong>CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM</strong></div>
              <div class="doc-tieu-ngu"><strong>Độc lập - Tự do - Hạnh phúc</strong></div>
              <div>-----</div>
              <div><strong>${esc(council.examTitle || 'HỘI ĐỒNG COI KIỂM TRA')} - ${esc(council.cohortTitle || council.name)}</strong></div>
            </div>
            <div class="doc-main-title">BIÊN BẢN GIAO NHẬN BÀI THI TẠI PHÒNG HỘI ĐỒNG THI</div>
            <div class="doc-meta-center">- Ngày thi: ${esc(sessionDateLabel(sess))} &nbsp;&nbsp;&nbsp;&nbsp; - Môn thi: ${esc(sess.subject)}</div>
            <table class="doc-table compact">
              <thead>
                <tr>
                  <th rowspan="3" style="width:34px">TT</th>
                  <th rowspan="3" style="width:68px">Phòng thi số</th>
                  <th colspan="3">Số thí sinh</th>
                  <th colspan="3">Số bài thi</th>
                  <th rowspan="3" style="width:46px">Số tờ</th>
                  <th colspan="4">HỌ TÊN VÀ CHỮ KÝ GIÁM THỊ GIAO BÀI THI</th>
                  <th rowspan="3" style="width:72px">GHI CHÚ</th>
                </tr>
                <tr>
                  <th rowspan="2" style="width:48px">Đăng ký</th>
                  <th rowspan="2" style="width:66px">Vắng<br/>(ghi SBD)</th>
                  <th rowspan="2" style="width:46px">Dự thi</th>
                  <th rowspan="2" style="width:48px">Phạm nội quy</th>
                  <th rowspan="2" style="width:48px">Thất lạc</th>
                  <th rowspan="2" style="width:48px">Đã nộp</th>
                  <th colspan="2">GIÁM THỊ 1</th>
                  <th colspan="2">GIÁM THỊ 2</th>
                </tr>
                <tr>
                  <th>Họ và tên</th>
                  <th style="width:64px">Chữ ký</th>
                  <th>Họ và tên</th>
                  <th style="width:64px">Chữ ký</th>
                </tr>
              </thead>
              <tbody>
                ${rowsHtml}
                <tr class="total-row">
                  <td colspan="2" class="c b">TỔNG CỘNG</td>
                  <td class="c b">${total}</td>
                  <td></td><td></td><td></td><td></td><td></td><td></td>
                  <td></td><td></td><td></td><td></td><td></td>
                </tr>
              </tbody>
            </table>
            <div class="doc-sign-row">
              <div><strong>THƯ KÝ HỘI ĐỒNG</strong></div>
              <div><strong>CHỦ TỊCH HỘI ĐỒNG COI KIỂM TRA</strong></div>
            </div>
          </div>
        `;
      }

      // f4: Bảng điểm danh thí sinh các phòng thi
      return `
        <div class="a4-sheet landscape ${idx > 0 ? 'page-break' : ''}">
          <div class="doc-center-hdr">
            <div><strong>CỘNG HOÀ XÃ HỘI CHỦ NGHĨA VIỆT NAM</strong></div>
            <div class="doc-tieu-ngu"><strong>Độc lập - Tự do - Hạnh phúc</strong></div>
            <div>-----</div>
            <div><strong>${esc(council.examTitle || 'HỘI ĐỒNG COI KIỂM TRA')} - ${esc(council.cohortTitle || council.name)}</strong></div>
          </div>
          <div class="doc-main-title">BẢNG ĐIỂM DANH THÍ SINH CÁC PHÒNG THI</div>
          <div class="doc-meta-center">- Ngày thi: ${esc(sessionDateLabel(sess))} &nbsp;&nbsp;&nbsp;&nbsp; - Môn thi: ${esc(sess.subject)}</div>
          <table class="doc-table compact">
            <thead>
              <tr>
                <th rowspan="3" style="width:34px">TT</th>
                <th rowspan="3" style="width:82px">Phòng thi số</th>
                <th colspan="3">Số thí sinh</th>
                <th colspan="4">HỌ TÊN VÀ CHỮ KÝ GIÁM THỊ</th>
              </tr>
              <tr>
                <th rowspan="2" style="min-width:260px">Ghi tên + Lớp</th>
                <th rowspan="2" style="width:56px">Vắng</th>
                <th rowspan="2" style="width:56px">Dự thi</th>
                <th colspan="2">GIÁM THỊ 1</th>
                <th colspan="2">GIÁM THỊ 2</th>
              </tr>
              <tr>
                <th style="min-width:155px">Họ và tên</th>
                <th style="width:74px">Chữ ký</th>
                <th style="min-width:155px">Họ và tên</th>
                <th style="width:74px">Chữ ký</th>
              </tr>
            </thead>
            <tbody>
              ${rooms
                .map((rm, rIdx) => {
                  const c = sessAssign.rooms?.[rm.id] || {};
                  const t1 = c.gt1 ? tMap.get(c.gt1) : null;
                  const t2 = c.gt2 ? tMap.get(c.gt2) : null;
                  return `<tr class="sig-row">
                    <td class="c">${rIdx + 1}</td>
                    <td class="c">${esc(formatRoomDisplay(rm.name))}</td>
                    <td></td><td></td><td></td>
                    <td>${t1 ? esc(formatFullName(t1.ho, t1.ten)) : ''}</td>
                    <td></td>
                    <td>${t2 ? esc(formatFullName(t2.ho, t2.ten)) : ''}</td>
                    <td></td>
                  </tr>`;
                })
                .join('')}
              <tr class="total-row">
                <td colspan="2" class="c b">TỔNG CỘNG</td>
                <td></td><td></td><td></td><td></td><td></td><td></td><td></td>
              </tr>
            </tbody>
          </table>
          <div class="doc-sign-row">
            <div><strong>THƯ KÝ HỘI ĐỒNG</strong></div>
            <div><strong>CHỦ TỊCH HỘI ĐỒNG THI</strong></div>
          </div>
        </div>
      `;
    })
    .join('');
}
