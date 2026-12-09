// js/store-smart.js
// Persistent Master Teacher DB, Council & Matrix Templates, Immutable Exam History, RBAC & Activity Log.

import { nextId } from './importers.js';
import { formatFullName, normalizeCategory, normalizeRole } from './subjects.js';

export const MASTER_DB_KEY = 'xep_giam_thi_master_db_v1';
export const SMART_META_KEY = 'xep_giam_thi_smart_meta_v1';
export const SMART_EXAM_KEY = 'xep_giam_thi_smart_exam_v1';

export const ROLES = {
  admin: { id: 'admin', label: 'Quản trị viên', short: 'Admin' },
  manager: { id: 'manager', label: 'Người phụ trách kỳ thi', short: 'Phụ trách' },
  viewer: { id: 'viewer', label: 'Người xem', short: 'Xem' },
};

function nowIso() {
  return new Date().toISOString();
}

export function formatDateTimeVi(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('vi-VN', {
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(iso);
  }
}

export function deepClone(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

// ============================================================================
// 1. MASTER TEACHER DATABASE (Persistent across all exams)
// ============================================================================
export function createEmptyMasterDb() {
  return {
    version: 1,
    nextCodeNum: 1,
    updatedAt: null,
    teachers: [],
  };
}

export function formatTeacherCode(num) {
  return `GV${String(Math.max(1, Number(num) || 1)).padStart(3, '0')}`;
}

export function generateTeacherCode(db) {
  if (!db) return 'GV001';
  if (!Number.isFinite(db.nextCodeNum) || db.nextCodeNum < 1) {
    db.nextCodeNum = (db.teachers?.length || 0) + 1;
  }
  const used = new Set((db.teachers || []).map((t) => t.code).filter(Boolean));
  while (used.has(formatTeacherCode(db.nextCodeNum))) {
    db.nextCodeNum += 1;
  }
  const code = formatTeacherCode(db.nextCodeNum);
  db.nextCodeNum += 1;
  return code;
}

export function normalizeMasterTeacherRecord(raw, db) {
  const ho = String(raw.ho || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const ten = String(raw.ten || '').normalize('NFC').replace(/\s+/g, ' ').trim().toUpperCase();
  const allowedRoomNames = Array.isArray(raw.allowedRoomNames)
    ? raw.allowedRoomNames.map((s) => String(s || '').trim()).filter(Boolean)
    : Array.isArray(raw.allowedRooms)
    ? raw.allowedRooms.map((s) => String(s || '').trim()).filter((s) => s && !s.startsWith('rm_'))
    : String(raw.allowedRoomsText || '')
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);

  return {
    id: raw.id || nextId('mt'),
    code: raw.code || (db ? generateTeacherCode(db) : 'GV001'),
    ho,
    ten,
    subject: String(raw.subject || 'Khác').normalize('NFC').replace(/\s+/g, ' ').trim() || 'Khác',
    role: normalizeRole(raw.role || raw.defaultDuty || 'GT'),
    category: normalizeCategory(raw.category || 'Biên chế'),
    healthLimited: Boolean(raw.healthLimited),
    allowedRoomNames,
    note: String(raw.note || '').trim(),
    createdAt: raw.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}

export function loadMasterDb() {
  try {
    const raw = localStorage.getItem(MASTER_DB_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.teachers)) {
        if (!Number.isFinite(parsed.nextCodeNum)) {
          parsed.nextCodeNum = parsed.teachers.length + 1;
        }
        return parsed;
      }
    }
  } catch (e) {
    console.warn('Could not load master teacher DB:', e);
  }
  return createEmptyMasterDb();
}

export function saveMasterDb(db) {
  if (!db) return;
  db.updatedAt = nowIso();
  try {
    localStorage.setItem(MASTER_DB_KEY, JSON.stringify(db));
  } catch (e) {
    console.warn('Could not persist master teacher DB:', e);
  }
}

// ============================================================================
// 2. SMART META: Templates, Exam History, RBAC Auth, Activity Log
// ============================================================================
export function createEmptySmartMeta() {
  return {
    version: 1,
    councilTemplates: [],
    matrixTemplates: [],
    examHistory: [],
    activityLog: [],
    auth: {
      role: 'admin',
      userName: 'Quản trị viên',
      adminPin: '',
    },
    aiSettings: {
      geminiApiKey: '',
    },
  };
}

export function loadSmartMeta() {
  try {
    const raw = localStorage.getItem(SMART_META_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const base = createEmptySmartMeta();
        return {
          ...base,
          ...parsed,
          councilTemplates: Array.isArray(parsed.councilTemplates) ? parsed.councilTemplates : [],
          matrixTemplates: Array.isArray(parsed.matrixTemplates) ? parsed.matrixTemplates : [],
          examHistory: Array.isArray(parsed.examHistory) ? parsed.examHistory : [],
          activityLog: Array.isArray(parsed.activityLog) ? parsed.activityLog : [],
          auth: { ...base.auth, ...(parsed.auth || {}) },
          aiSettings: { ...base.aiSettings, ...(parsed.aiSettings || {}) },
        };
      }
    }
  } catch (e) {
    console.warn('Could not load smart meta:', e);
  }
  return createEmptySmartMeta();
}

export function saveSmartMeta(meta) {
  if (!meta) return;
  try {
    localStorage.setItem(SMART_META_KEY, JSON.stringify(meta));
  } catch (e) {
    console.warn('Could not persist smart meta:', e);
  }
}

export function appendActivityLog(meta, action, detail = '') {
  if (!meta) return;
  if (!Array.isArray(meta.activityLog)) meta.activityLog = [];
  meta.activityLog.unshift({
    id: nextId('log'),
    at: nowIso(),
    user: meta.auth?.userName || ROLES[meta.auth?.role || 'admin']?.label || 'Hệ thống',
    role: meta.auth?.role || 'admin',
    action: String(action || ''),
    detail: String(detail || ''),
  });
  if (meta.activityLog.length > 500) {
    meta.activityLog.length = 500;
  }
  saveSmartMeta(meta);
}

/**
 * RBAC check across the 3 roles (admin, manager, viewer) + exam lock state.
 */
export function canPerform(meta, action, exam = null) {
  const role = meta?.auth?.role || 'admin';
  const locked = Boolean(exam?.finalized?.locked);

  if (action === 'view' || action === 'export_report') {
    return true;
  }
  if (role === 'viewer') {
    return false;
  }
  if (action === 'unlock_exam' || action === 'manage_pin' || action === 'delete_history' || action === 'reset_master_db') {
    return role === 'admin';
  }
  if (locked && (action === 'edit_exam' || action === 'edit_schedule' || action === 'run_filter' || action === 'edit_assignment' || action === 'finalize_exam')) {
    return false;
  }
  if (role === 'admin') {
    return true;
  }
  // manager role
  const managerAllowed = new Set([
    'manage_master_teachers',
    'edit_exam',
    'edit_templates',
    'edit_schedule',
    'run_filter',
    'edit_assignment',
    'finalize_exam',
    'clone_exam',
  ]);
  return managerAllowed.has(action);
}

// ============================================================================
// 3. CURRENT WORKING SMART EXAM STATE
// ============================================================================
export function buildDefaultDecisionText(info = {}) {
  const unit = [info.orgLine2, info.orgLine3]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' - ');
  return unit ? `(đính kèm quyết định của ${unit})` : '';
}

export function createDefaultExamInfo(appMeta = {}) {
  const l1 = appMeta.orgLine1 ?? 'SỞ GIÁO DỤC & ĐÀO TẠO TP. HỒ CHÍ MINH';
  const l2 = appMeta.orgLine2 ?? 'TRUNG TÂM GIÁO DỤC NGHỀ NGHIỆP';
  const l3 = appMeta.orgLine3 ?? 'GIÁO DỤC THƯỜNG XUYÊN QUẬN 12';
  return {
    examName: 'KỲ KIỂM TRA CUỐI HỌC KỲ 1',
    councilName: 'Hội đồng coi thi Trung tâm',
    orgLine1: l1,
    orgLine2: l2,
    orgLine3: l3,
    schoolYear: '2026 - 2027',
    examPeriodText: 'Từ ngày 15/12/2026 đến ngày 20/12/2026',
    startDate: '2026-12-15',
    endDate: '2026-12-20',
    managerName: '',
    decisionText: buildDefaultDecisionText({ orgLine2: l2, orgLine3: l3 }),
    extraInfo: 'Phân công theo quy trình lọc 3 nhóm ưu tiên (VP+NV → Biên chế → Thỉnh giảng 3–5 tiết)',
  };
}

export function createDefaultFormConfig(examInfo = {}) {
  const unitName = [examInfo.orgLine2, examInfo.orgLine3]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' - ');
  return {
    mainTitle: 'DANH SÁCH PHÂN CÔNG GIÁM THỊ COI THI',
    subTitle: `${examInfo.examName || 'KỲ KIỂM TRA'} - NĂM HỌC ${examInfo.schoolYear || '2026 - 2027'}`,
    unitName: unitName || 'TRUNG TÂM GDNN-GDTX QUẬN 12',
    councilTitle: examInfo.councilName || 'HỘI ĐỒNG COI THI',
    preparerName: examInfo.managerName || '',
    preparerTitle: 'NGƯỜI LẬP BẢNG',
    signerName: '',
    signerTitle: 'CHỦ TỊCH HỘI ĐỒNG THI',
    footerText: 'Ghi chú: Giám thị có mặt tại Hội đồng thi trước giờ mở đề ít nhất 15 phút.',
  };
}

export function createEmptySmartExam(appMeta = {}, template = null) {
  const examInfo = template?.examInfo
    ? { ...createDefaultExamInfo(appMeta), ...deepClone(template.examInfo) }
    : createDefaultExamInfo(appMeta);
  const formConfig = template?.formConfig
    ? { ...createDefaultFormConfig(examInfo), ...deepClone(template.formConfig) }
    : createDefaultFormConfig(examInfo);

  return {
    id: nextId('exam'),
    createdAt: nowIso(),
    updatedAt: nowIso(),
    examInfo,
    formConfig,
    scheduleImport: {
      fileName: '',
      fileType: '',
      fileSize: 0,
      uploadedAt: null,
      rawOcrText: '',
      ocrEngine: '',
      pageCount: 0,
    },
    shifts: [],
    roomConfigs: {},
    selectedTeacherIds: null, // null = chọn tất cả GV gốc; Array<string> = chỉ các GV được tích chọn
    leaveExcludeWholeDay: false,
    shiftsConfirmed: false,
    confirmedAt: null,
    matrixData: null,
    manualMatchOverrides: {},
    leaveData: null,
    leaveMatchOverrides: {},
    filterConfig: {
      proctorsPerRoom: 2,
      reserveCount: 0,
      extraCount: 0,
      minTgPeriods: 3,
      maxTgPeriods: 5,
      customRuleNote: 'Chỉ lấy đủ GT cho số phòng theo quy định (dự phòng = 0); Nhóm 1 (VP+NV) → Nhóm 2 (Biên chế) → Nhóm 3 (Thỉnh giảng 3–5 tiết); tự động loại GV nghỉ coi thi.',
    },
    filterResult: null,
    assignment: null,
    plans: [],
    finalized: {
      locked: false,
      lockedAt: null,
      lockedBy: null,
      historyId: null,
    },
    adjustments: [],
  };
}

export function loadSmartExam(appMeta = {}) {
  try {
    const raw = localStorage.getItem(SMART_EXAM_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.id) {
        const base = createEmptySmartExam(appMeta);
        const mergedInfo = { ...base.examInfo, ...(parsed.examInfo || {}) };
        if (parsed.examInfo && parsed.examInfo.decisionText === undefined) {
          mergedInfo.decisionText = buildDefaultDecisionText(mergedInfo);
        }
        return {
          ...base,
          ...parsed,
          examInfo: mergedInfo,
          formConfig: { ...base.formConfig, ...(parsed.formConfig || {}) },
          scheduleImport: { ...base.scheduleImport, ...(parsed.scheduleImport || {}) },
          filterConfig: { ...base.filterConfig, ...(parsed.filterConfig || {}) },
          finalized: { ...base.finalized, ...(parsed.finalized || {}) },
          shifts: Array.isArray(parsed.shifts) ? parsed.shifts : [],
          roomConfigs: parsed.roomConfigs && typeof parsed.roomConfigs === 'object' ? parsed.roomConfigs : {},
          selectedTeacherIds: Array.isArray(parsed.selectedTeacherIds) ? parsed.selectedTeacherIds : null,
          leaveExcludeWholeDay: Boolean(parsed.leaveExcludeWholeDay),
          plans: Array.isArray(parsed.plans) ? parsed.plans : [],
          adjustments: Array.isArray(parsed.adjustments) ? parsed.adjustments : [],
          manualMatchOverrides: parsed.manualMatchOverrides || {},
          leaveData: parsed.leaveData || null,
          leaveMatchOverrides: parsed.leaveMatchOverrides || {},
        };
      }
    }
  } catch (e) {
    console.warn('Could not load smart exam:', e);
  }
  return createEmptySmartExam(appMeta);
}

export function saveSmartExam(exam) {
  if (!exam) return;
  exam.updatedAt = nowIso();
  try {
    localStorage.setItem(SMART_EXAM_KEY, JSON.stringify(exam));
  } catch (e) {
    console.warn('Could not persist smart exam:', e);
  }
}

// ============================================================================
// 4. TEMPLATES, ARCHIVE & CLONE
// ============================================================================
export function saveCouncilTemplate(meta, name, examInfo, formConfig, existingId = null) {
  if (!meta) return null;
  if (!Array.isArray(meta.councilTemplates)) meta.councilTemplates = [];
  if (existingId) {
    const idx = meta.councilTemplates.findIndex((t) => t.id === existingId);
    if (idx >= 0) {
      meta.councilTemplates[idx] = {
        ...meta.councilTemplates[idx],
        name: name || meta.councilTemplates[idx].name,
        examInfo: deepClone(examInfo),
        formConfig: deepClone(formConfig),
        updatedAt: nowIso(),
      };
      saveSmartMeta(meta);
      return meta.councilTemplates[idx];
    }
  }
  const tpl = {
    id: nextId('tpl_hd'),
    name: String(name || examInfo?.councilName || 'Mẫu Hội đồng').trim(),
    examInfo: deepClone(examInfo),
    formConfig: deepClone(formConfig),
    updatedAt: nowIso(),
  };
  meta.councilTemplates.unshift(tpl);
  saveSmartMeta(meta);
  return tpl;
}

export function saveMatrixTemplate(meta, name, matrixData, existingId = null) {
  if (!meta || !matrixData) return null;
  if (!Array.isArray(meta.matrixTemplates)) meta.matrixTemplates = [];
  if (existingId) {
    const idx = meta.matrixTemplates.findIndex((t) => t.id === existingId);
    if (idx >= 0) {
      meta.matrixTemplates[idx] = {
        ...meta.matrixTemplates[idx],
        name: name || meta.matrixTemplates[idx].name,
        filename: matrixData.filename || meta.matrixTemplates[idx].filename,
        columns: deepClone(matrixData.columns),
        rows: deepClone(matrixData.rows),
        updatedAt: nowIso(),
      };
      saveSmartMeta(meta);
      return meta.matrixTemplates[idx];
    }
  }
  const tpl = {
    id: nextId('tpl_mx'),
    name: String(name || matrixData.name || 'Mẫu ma trận 18 ca').trim(),
    filename: matrixData.filename || '',
    columns: deepClone(matrixData.columns || []),
    rows: deepClone(matrixData.rows || []),
    updatedAt: nowIso(),
  };
  meta.matrixTemplates.unshift(tpl);
  saveSmartMeta(meta);
  return tpl;
}

/**
 * Saves an immutable snapshot of the completed/finalized exam into examHistory.
 * Never overwrites previous exams.
 */
export function archiveExamToHistory(meta, exam, masterDb, reason = 'Chốt phân công') {
  if (!meta || !exam) return null;
  if (!Array.isArray(meta.examHistory)) meta.examHistory = [];

  const snapshot = {
    id: nextId('hist'),
    examId: exam.id,
    savedAt: nowIso(),
    savedBy: meta.auth?.userName || ROLES[meta.auth?.role || 'admin']?.label || 'Quản trị viên',
    role: meta.auth?.role || 'admin',
    reason,
    locked: Boolean(exam.finalized?.locked),
    examInfo: deepClone(exam.examInfo),
    formConfig: deepClone(exam.formConfig),
    masterTeachersSnapshot: deepClone(masterDb?.teachers || []).map((t) => ({
      ...t,
      fullName: formatFullName(t.ho, t.ten),
    })),
    originalScheduleFile: deepClone(exam.scheduleImport),
    confirmedShifts: deepClone(exam.shifts || []),
    matrixSnapshot: deepClone(exam.matrixData),
    filterConfig: deepClone(exam.filterConfig),
    filterResult: deepClone(exam.filterResult),
    assignment: deepClone(exam.assignment),
    adjustments: deepClone(exam.adjustments || []),
  };

  meta.examHistory.unshift(snapshot);
  saveSmartMeta(meta);
  return snapshot;
}

/**
 * Clones an archived exam into a brand-new working exam:
 * Keeps exam info structure, form headers/footers, and optional matrix template structure,
 * while resetting schedule file, shifts, confirmation gate, filter result, and assignments.
 */
export function cloneHistoryToNewExam(historyRecord, appMeta = {}) {
  const fresh = createEmptySmartExam(appMeta, {
    examInfo: historyRecord?.examInfo,
    formConfig: historyRecord?.formConfig,
  });
  fresh.examInfo.examName = `${fresh.examInfo.examName || 'Kỳ thi'} (Kỳ mới)`;
  fresh.filterConfig = {
    ...fresh.filterConfig,
    ...(deepClone(historyRecord?.filterConfig) || {}),
  };
  if (historyRecord?.matrixSnapshot) {
    fresh.matrixData = deepClone(historyRecord.matrixSnapshot);
  }
  return fresh;
}

export function buildFullSmartBackupPayload(classicState, masterDb, smartMeta, smartExam) {
  return {
    backupFormat: 'xep_giam_thi_smart_bundle_v1',
    exportedAt: nowIso(),
    classicState: deepClone(classicState),
    masterDb: deepClone(masterDb),
    smartMeta: deepClone(smartMeta),
    smartExam: deepClone(smartExam),
  };
}
