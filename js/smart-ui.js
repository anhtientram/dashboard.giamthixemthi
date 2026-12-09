// js/smart-ui.js
// Interactive UI controller for Smart Invigilator Allocation (7 integrated steps covering Sections 1-10).

import { importRoomsFromExcel, nextId } from './importers.js';
import {
  expandRoomListFromCount,
  extractScheduleFromImage,
  extractScheduleFromPdf,
  parseRoomListInput,
  parseScheduleTextToShifts,
} from './schedule-ocr.js';
import {
  PRIORITY_TIER,
  auditSmartAssignment,
  compareAssignmentPlans,
  createCustomMatrixData,
  exportLeaveTemplateXlsx,
  exportMasterRosterXlsx,
  exportMatrixTemplateXlsx,
  importLeaveScheduleXlsx,
  importMasterRosterXlsx,
  importShiftMatrixXlsx,
  isTeacherOnLeaveForShift,
  matchMatrixToMaster,
  mergeMasterRoster,
  proposeSmartAssignment,
  runSmartFilter,
} from './smart-filter.js';
import {
  SMART_REPORT_DEFS,
  buildSingleSmartReportXlsx,
  buildSmartReportsZip,
  renderSmartReportPrintHtml,
} from './smart-reports.js';
import {
  ROLES,
  appendActivityLog,
  archiveExamToHistory,
  buildDefaultDecisionText,
  canPerform,
  cloneHistoryToNewExam,
  createEmptySmartExam,
  deepClone,
  formatDateTimeVi,
  generateTeacherCode,
  loadMasterDb,
  loadSmartExam,
  loadSmartMeta,
  normalizeMasterTeacherRecord,
  saveCouncilTemplate,
  saveMasterDb,
  saveMatrixTemplate,
  saveSmartExam,
  saveSmartMeta,
} from './store-smart.js';
import { compareRoomNames, formatFullName, normalizeViName, stripAccentsUpper } from './subjects.js';

const SMART_STEPS = [
  { id: 1, num: '1', label: 'DS Giáo viên gốc' },
  { id: 2, num: '2', label: 'Hội đồng & Tiêu đề' },
  { id: 3, num: '3', label: 'Lịch thi & Phòng thi' },
  { id: 4, num: '4', label: 'Ma trận & Lọc 3 nhóm' },
  { id: 5, num: '5', label: 'Phân công & Chốt' },
  { id: 6, num: '6', label: 'Xuất 5 File QĐ & Báo cáo' },
  { id: 7, num: '7', label: 'Lịch sử & Phân quyền' },
];

export function createSmartController(bridge) {
  let masterDb = loadMasterDb();
  let smartMeta = loadSmartMeta();
  let smartExam = loadSmartExam(bridge.getAppMeta());

  let smartStep = 1;
  let teacherSearch = '';
  let fSubject = 'ALL';
  let fRole = 'ALL';
  let fCategory = 'ALL';
  let fHealth = 'ALL';
  let fPrioRoom = 'ALL';
  let fSelected = 'ALL'; // 'ALL' | 'SELECTED' | 'UNSELECTED'
  let tSortBy = 'code';

  let activeFilterShiftId = null;
  let activeFilterGroupTab = 'eligible'; // 'g1' | 'g2' | 'g3' | 'eligible' | 'ineligible'
  let activeAssignShiftId = null;
  let showMatrixEditor = false;
  let ocrPreviewUrl = null;
  let ocrStatusText = '';
  let ocrProgressPct = 0;
  let selectedReportId = 'full_exam';
  let step6SubTab = 'official5'; // 'official5' | 'dashboard' | 'reports8'
  let officialDocType = 'f1a';
  let officialSessionFilter = 'ALL';
  let swapPending = null; // { sid, rm, sidx, isres, label }
  let logFilter = '';
  let teacherLookupQuery = '';
  let _searchDebounce = null;

  const esc = bridge.esc;
  const toast = bridge.toast;
  const openModal = bridge.openModal;
  const closeModal = bridge.closeModal;
  const downloadBlob = bridge.downloadBlob;

  function persistAll(skipRemote = false, opts = {}) {
    saveMasterDb(masterDb);
    saveSmartMeta(smartMeta);
    saveSmartExam(smartExam);
    bridge.onMasterTeachersUpdated(masterDb.teachers, skipRemote);
    if (!skipRemote && bridge.onSmartStateMutated) {
      bridge.onSmartStateMutated(opts);
    }
  }

  function logAndSave(action, detail = '', opts = {}) {
    appendActivityLog(smartMeta, action, detail);
    persistAll(false, opts);
  }

  function requirePerm(action, deniedMsg = 'Bạn không có quyền thực hiện thao tác này.') {
    if (!canPerform(smartMeta, action, smartExam)) {
      toast(
        smartExam.finalized?.locked && smartMeta.auth?.role !== 'viewer'
          ? 'Kỳ thi đã chốt & khoá. Chỉ Quản trị viên mới được mở khoá để chỉnh sửa.'
          : deniedMsg,
        'warn'
      );
      return false;
    }
    return true;
  }

  function getProgressStatus() {
    const c1 = masterDb.teachers.length > 0;
    const c2 = Boolean(smartExam.examInfo.examName && smartExam.examInfo.councilName);
    const c3 = smartExam.shifts.length > 0 && Boolean(smartExam.shiftsConfirmed);
    const c4 = Boolean(smartExam.filterResult && Object.keys(smartExam.filterResult.perShift || {}).length > 0);
    const c5 = Boolean(smartExam.assignment && Object.keys(smartExam.assignment.shifts || {}).length > 0);
    const c6 = Boolean(smartExam.finalized?.locked);
    const doneCount = [c1, c2, c3, c4, c5, c6].filter(Boolean).length;
    return {
      pct: Math.round((doneCount / 6) * 100),
      stepDone: { 1: c1, 2: c2, 3: c3, 4: c4, 5: c5, 6: c5, 7: c6 },
    };
  }

  function render() {
    const root = document.getElementById('smart-root');
    if (!root) return;
    bridge.renderRoleIndicator();

    const prog = getProgressStatus();
    const roleInfo = ROLES[smartMeta.auth?.role || 'admin'] || ROLES.admin;

    root.innerHTML = `
      <div class="smart-progress-bar no-print">
        <div class="smart-progress-info">
          <span>
            <strong>${esc(smartExam.examInfo.examName || 'Kỳ thi mới')}</strong>
            · ${esc(smartExam.examInfo.councilName || '')}
            ${
              smartExam.finalized?.locked
                ? '<span class="badge badge-danger" style="margin-left:6px">🔒 ĐÃ CHỐT CHÍNH THỨC</span>'
                : '<span class="badge badge-blue" style="margin-left:6px">📝 Bản nháp</span>'
            }
          </span>
          <span>
            Kho GV gốc: <strong>${masterDb.teachers.length}</strong> ·
            Vai trò: <strong>${esc(roleInfo.label)}</strong> (${esc(smartMeta.auth?.userName || '')}) ·
            Tiến độ: <strong>${prog.pct}%</strong>
          </span>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${prog.pct}%"></div></div>
      </div>

      <nav class="stepper smart-stepper no-print" id="smart-stepper">
        ${SMART_STEPS.map(
          (st) => `
          <button class="step-btn ${smartStep === st.id ? 'active' : ''} ${prog.stepDone[st.id] ? 'done' : ''}" data-sstep="${st.id}">
            <span class="step-num">${prog.stepDone[st.id] && smartStep !== st.id ? '✓' : st.num}</span>
            <span class="step-label">${st.label}</span>
          </button>
        `
        ).join('')}
      </nav>

      <main class="main-content" id="smart-main"></main>
    `;

    root.querySelectorAll('#smart-stepper .step-btn').forEach((btn) => {
      btn.onclick = () => {
        smartStep = Number(btn.dataset.sstep);
        render();
      };
    });

    const main = document.getElementById('smart-main');
    if (smartStep === 1) renderStep1(main);
    else if (smartStep === 2) renderStep2(main);
    else if (smartStep === 3) renderStep3(main);
    else if (smartStep === 4) renderStep4(main);
    else if (smartStep === 5) renderStep5(main);
    else if (smartStep === 6) renderStep6(main);
    else if (smartStep === 7) renderStep7(main);
  }

  // ==========================================================================
  // S1: QUẢN LÝ GIÁO VIÊN – DỮ LIỆU GỐC & CHỌN NGUỒN ĐƯA SANG MA TRẬN / LỌC
  // ==========================================================================
  function getSelectedIdSet() {
    if (!Array.isArray(smartExam.selectedTeacherIds)) {
      return new Set(masterDb.teachers.map((t) => t.id));
    }
    const validIds = new Set(masterDb.teachers.map((t) => t.id));
    const sel = new Set();
    smartExam.selectedTeacherIds.forEach((id) => {
      if (validIds.has(id)) sel.add(id);
    });
    return sel;
  }

  function getSelectedMasterTeachers() {
    if (!Array.isArray(smartExam.selectedTeacherIds)) {
      return masterDb.teachers;
    }
    const sel = getSelectedIdSet();
    return masterDb.teachers.filter((t) => sel.has(t.id));
  }

  function setSelectedIdSet(nextSet) {
    const allIds = masterDb.teachers.map((t) => t.id);
    const allChecked = allIds.length > 0 && allIds.every((id) => nextSet.has(id));
    smartExam.selectedTeacherIds = allChecked ? null : allIds.filter((id) => nextSet.has(id));
    syncFilterAndPurgeAssignment();
    persistAll();
  }

  function getEffectiveFilterConfig() {
    return {
      ...(smartExam.filterConfig || {}),
      leaveExcludeWholeDay: Boolean(smartExam.leaveExcludeWholeDay),
    };
  }

  function syncFilterAndPurgeAssignment() {
    const activeTeachers = getSelectedMasterTeachers();
    const activeIds = new Set(activeTeachers.map((t) => t.id));
    const confirmedShifts = (smartExam.shifts || []).filter((s) => s.confirmed);
    const effCfg = getEffectiveFilterConfig();
    const lvRes = smartExam.leaveData
      ? matchMatrixToMaster(smartExam.leaveData, activeTeachers, smartExam.leaveMatchOverrides || {}, masterDb.teachers)
      : null;

    // Auto-refresh filterResult if shifts are confirmed and filterResult already existed
    if (smartExam.shiftsConfirmed && confirmedShifts.length > 0 && smartExam.filterResult) {
      const mRes = smartExam.matrixData
        ? matchMatrixToMaster(smartExam.matrixData, activeTeachers, smartExam.manualMatchOverrides || {}, masterDb.teachers)
        : null;
      smartExam.filterResult = runSmartFilter(
        smartExam.shifts,
        activeTeachers,
        smartExam.matrixData,
        mRes,
        effCfg,
        smartExam.leaveData,
        lvRes
      );
    }

    // Hard purge: remove any unchecked or on-leave teacher from existing assignment immediately
    if (smartExam.assignment?.shifts) {
      const leaveOpts = {
        allShifts: confirmedShifts,
        excludeWholeDay: Boolean(smartExam.leaveExcludeWholeDay),
      };
      confirmedShifts.forEach((sess) => {
        const sa = smartExam.assignment.shifts[sess.id];
        if (!sa) return;
        const shouldRemove = (tId) => {
          if (!tId) return false;
          if (!activeIds.has(tId)) return true;
          if (smartExam.leaveData && lvRes) {
            return isTeacherOnLeaveForShift(tId, sess, smartExam.leaveData, lvRes, leaveOpts).onLeave;
          }
          return false;
        };
        Object.keys(sa.rooms || {}).forEach((rm) => {
          sa.rooms[rm] = (sa.rooms[rm] || []).map((tId) => (shouldRemove(tId) ? null : tId));
        });
        sa.reserves = (sa.reserves || []).filter((tId) => !shouldRemove(tId));
        sa.vp = (sa.vp || []).filter((tId) => !shouldRemove(tId));
        sa.gs = (sa.gs || []).filter((tId) => !shouldRemove(tId));
      });
    }
  }

  function getFilteredMasterTeachers() {
    const q = normalizeViName(teacherSearch);
    const selSet = getSelectedIdSet();
    const list = masterDb.teachers.filter((t) => {
      if (fSubject !== 'ALL' && t.subject !== fSubject) return false;
      if (fRole !== 'ALL' && t.role !== fRole) return false;
      if (fCategory !== 'ALL' && t.category !== fCategory) return false;
      if (fHealth === 'WEAK' && !t.healthLimited) return false;
      if (fHealth === 'NORMAL' && t.healthLimited) return false;
      if (fPrioRoom === 'HAS' && !(t.allowedRoomNames && t.allowedRoomNames.length > 0)) return false;
      if (fPrioRoom === 'NONE' && t.allowedRoomNames && t.allowedRoomNames.length > 0) return false;
      if (fSelected === 'SELECTED' && !selSet.has(t.id)) return false;
      if (fSelected === 'UNSELECTED' && selSet.has(t.id)) return false;
      if (q) {
        const hay = normalizeViName(`${t.code} ${t.ho} ${t.ten} ${t.subject} ${t.note}`);
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    list.sort((a, b) => {
      if (tSortBy === 'ten') return (a.ten || '').localeCompare(b.ten || '', 'vi');
      if (tSortBy === 'subject') return (a.subject || '').localeCompare(b.subject || '', 'vi');
      if (tSortBy === 'category') return (a.category || '').localeCompare(b.category || '', 'vi');
      return (a.code || '').localeCompare(b.code || '', 'vi');
    });
    return list;
  }

  function renderMasterTeacherRowsHtml(list, canEdit) {
    if (list.length === 0) {
      return `<tr><td colspan="11" class="c" style="padding:24px;color:#64748b">Không có giáo viên nào khớp bộ lọc. Hãy tải file <code>Mau_Danh_Sach_Giao_Vien_Toan_Truong.xlsx</code> hoặc bấm <strong>+ Thêm Giáo viên</strong>.</td></tr>`;
    }
    const selSet = getSelectedIdSet();
    return list
      .map((t, idx) => {
        const checked = selSet.has(t.id);
        return `
      <tr style="${checked ? '' : 'opacity:0.55;background:#f8fafc'}">
        <td class="c">
          <input type="checkbox" class="m-chk-select" data-id="${t.id}" ${checked ? 'checked' : ''} ${canEdit ? '' : 'disabled'} title="Chọn giáo viên này đưa sang Ma trận &amp; Lọc 3 nhóm" />
        </td>
        <td class="c">${idx + 1}</td>
        <td class="c"><span class="badge badge-gray">${esc(t.code)}</span></td>
        <td>${esc(t.ho)}</td>
        <td><strong>${esc(t.ten)}</strong></td>
        <td class="c">${esc(t.subject)}</td>
        <td class="c"><span class="badge ${t.role === 'VP' ? 'badge-warn' : t.role === 'GS' ? 'badge-purple' : 'badge-blue'}">${esc(t.role)}</span></td>
        <td class="c"><span class="badge ${t.category === 'Nhân viên' ? 'badge-warn' : t.category === 'Thỉnh giảng' ? 'badge-gray' : 'badge-green'}">${esc(t.category)}</span></td>
        <td class="c">${t.healthLimited ? '<span class="badge badge-danger">❤️ Yếu</span>' : '—'}</td>
        <td style="font-size:12px">${(t.allowedRoomNames || []).length ? `<span class="badge badge-green">${esc(t.allowedRoomNames.join(', '))}</span>` : '<span style="color:#94a3b8">—</span>'}</td>
        <td class="c">
          <div style="display:flex;gap:4px;justify-content:center">
            <button class="btn btn-xs btn-outline m-btn-edit" data-id="${t.id}" ${canEdit ? '' : 'disabled'}>Sửa</button>
            <button class="btn btn-xs btn-ghost-danger m-btn-del" data-id="${t.id}" ${canEdit ? '' : 'disabled'}>Xoá</button>
          </div>
        </td>
      </tr>
    `;
      })
      .join('');
  }

  function updateStep1SelectionIndicators(visibleList) {
    const selSet = getSelectedIdSet();
    const selCntEl = document.getElementById('s1-sel-cnt');
    if (selCntEl) selCntEl.textContent = String(selSet.size);
    const kpiSelEl = document.getElementById('s1-kpi-sel-sub');
    if (kpiSelEl) kpiSelEl.textContent = `Đã chọn lọc: ${selSet.size} / ${masterDb.teachers.length} GV`;
    const chkAll = document.getElementById('s1-select-all');
    if (chkAll) {
      const vis = visibleList || getFilteredMasterTeachers();
      const visChecked = vis.filter((t) => selSet.has(t.id)).length;
      chkAll.checked = vis.length > 0 && visChecked === vis.length;
      chkAll.indeterminate = visChecked > 0 && visChecked < vis.length;
    }
  }

  function bindMasterTableEvents(tbody, canEdit) {
    tbody.querySelectorAll('.m-chk-select').forEach((chk) => {
      chk.onchange = () => {
        if (!requirePerm('manage_master_teachers')) {
          chk.checked = !chk.checked;
          return;
        }
        const nextSet = getSelectedIdSet();
        if (chk.checked) nextSet.add(chk.dataset.id);
        else nextSet.delete(chk.dataset.id);
        setSelectedIdSet(nextSet);
        const tr = chk.closest('tr');
        if (tr) {
          tr.style.opacity = chk.checked ? '' : '0.55';
          tr.style.background = chk.checked ? '' : '#f8fafc';
        }
        updateStep1SelectionIndicators();
      };
    });
    tbody.querySelectorAll('.m-btn-edit').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('manage_master_teachers')) return;
        const t = masterDb.teachers.find((x) => x.id === btn.dataset.id);
        if (t) openMasterTeacherModal(t);
      };
    });
    tbody.querySelectorAll('.m-btn-del').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('manage_master_teachers')) return;
        const t = masterDb.teachers.find((x) => x.id === btn.dataset.id);
        if (!t) return;
        masterDb.teachers = masterDb.teachers.filter((x) => x.id !== t.id);
        if (Array.isArray(smartExam.selectedTeacherIds)) {
          smartExam.selectedTeacherIds = smartExam.selectedTeacherIds.filter((id) => id !== t.id);
        }
        syncFilterAndPurgeAssignment();
        logAndSave('Xoá GV gốc', `${t.code} - ${formatFullName(t.ho, t.ten)} (Lịch sử cũ vẫn giữ nguyên snapshot)`);
        toast(`Đã xoá ${formatFullName(t.ho, t.ten)} khỏi DS gốc (hồ sơ lịch sử cũ không bị ảnh hưởng).`);
        render();
      };
    });
  }

  function renderStep1(main) {
    const canEdit = canPerform(smartMeta, 'manage_master_teachers', smartExam);
    const list = getFilteredMasterTeachers();
    const subjects = Array.from(new Set(masterDb.teachers.map((t) => t.subject).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'vi'));
    const cntVpNv = masterDb.teachers.filter((t) => t.role === 'VP' || t.category === 'Nhân viên').length;
    const cntBc = masterDb.teachers.filter((t) => !(t.role === 'VP' || t.category === 'Nhân viên') && t.category === 'Biên chế').length;
    const cntTg = masterDb.teachers.filter((t) => !(t.role === 'VP' || t.category === 'Nhân viên') && t.category === 'Thỉnh giảng').length;
    const cntWeak = masterDb.teachers.filter((t) => t.healthLimited).length;

    // Duplicate name detection notice
    const nameCounts = new Map();
    masterDb.teachers.forEach((t) => {
      const k = normalizeViName(formatFullName(t.ho, t.ten));
      if (!nameCounts.has(k)) nameCounts.set(k, []);
      nameCounts.get(k).push(t);
    });
    const dupNames = Array.from(nameCounts.values()).filter((arr) => arr.length > 1);

    main.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Bước 1: Quản lý Danh sách Giáo viên Toàn trường (Dữ liệu gốc cố định)</h2>
            <p class="card-desc">Chỉ nhập 1 lần đầu tiên; dữ liệu được lưu cố định và tự động tái sử dụng cho mọi kỳ thi sau. Khóa định danh dùng <strong>Mã GV nội bộ (GVxxx)</strong>, an toàn khi có GV trùng tên.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm btn-outline" id="s1-dl-sample">⬇ Tải file mẫu 9 cột</button>
            <button class="btn btn-sm btn-success" id="s1-export-xlsx" ${masterDb.teachers.length ? '' : 'disabled'}>⬇ Xuất Excel DS gốc</button>
            <button class="btn btn-sm btn-primary" id="s1-add-gv" ${canEdit ? '' : 'disabled'}>+ Thêm Giáo viên</button>
          </div>
        </div>

        <div class="kpi-grid">
          <div class="kpi-card ok">
            <div class="kpi-label">Tổng nhân sự gốc</div>
            <div class="kpi-val">${masterDb.teachers.length}</div>
            <div class="kpi-sub" id="s1-kpi-sel-sub">Đã chọn lọc: ${getSelectedIdSet().size} / ${masterDb.teachers.length} GV</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Nhóm 1 (VP + Nhân viên)</div>
            <div class="kpi-val">${cntVpNv}</div>
            <div class="kpi-sub">Ưu tiên không xét 3–5 tiết</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Nhóm 2 (Biên chế)</div>
            <div class="kpi-val">${cntBc}</div>
            <div class="kpi-sub">Nguồn chính, không xét 3–5 tiết</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Nhóm 3 (Thỉnh giảng)</div>
            <div class="kpi-val">${cntTg}</div>
            <div class="kpi-sub">Lọc 3–5 tiết theo ma trận</div>
          </div>
          <div class="kpi-card ${cntWeak > 0 ? 'warn' : ''}">
            <div class="kpi-label">Sức khoẻ yếu</div>
            <div class="kpi-val">${cntWeak}</div>
            <div class="kpi-sub">Ưu tiên đúng phòng chỉ định</div>
          </div>
        </div>

        ${
          dupNames.length > 0
            ? `<div class="alert-box warn">
                👥 Phát hiện <strong>${dupNames.length}</strong> nhóm giáo viên trùng họ tên (được tách bằng Mã GV nội bộ riêng):
                ${dupNames
                  .map(
                    (arr) =>
                      `<strong>${esc(formatFullName(arr[0].ho, arr[0].ten))}</strong> (${arr.map((x) => `${esc(x.code)}: ${esc(x.subject)}`).join(' | ')})`
                  )
                  .join('; ')}
              </div>`
            : ''
        }

        <div class="dropzone" id="s1-dropzone" style="margin-top:10px">
          <div class="dropzone-title">📥 Nhập từ file Excel <code>Mau_Danh_Sach_Giao_Vien_Toan_Truong.xlsx</code> (sheet <code>DS_GIAO_VIEN</code>) hoặc CSV</div>
          <div class="dropzone-sub">Tự động đọc đủ 9 cột (STT, HỌ, TÊN, MÔN DẠY, VAI TRÒ, SỨC KHOẺ YẾU, PHÒNG ƯU TIÊN, GHI CHÚ, Phân loại) &amp; kiểm tra trùng lặp trước khi lưu.</div>
          <input type="file" id="s1-file-inp" accept=".xlsx,.csv,.tsv" hidden />
        </div>
      </div>

      <div class="card">
        <div class="filter-bar">
          <input type="text" id="s1-search" placeholder="🔍 Tìm theo họ tên, mã GV, môn..." value="${esc(teacherSearch)}" style="min-width:220px;flex:1" />
          <select id="s1-f-subj"><option value="ALL">Môn: Tất cả</option>${subjects.map((s) => `<option value="${esc(s)}" ${fSubject === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select>
          <select id="s1-f-role">
            <option value="ALL">Vai trò: Tất cả</option>
            ${['GT', 'VP', 'GS'].map((r) => `<option value="${r}" ${fRole === r ? 'selected' : ''}>Vai trò: ${r}</option>`).join('')}
          </select>
          <select id="s1-f-cat">
            <option value="ALL">Phân loại: Tất cả</option>
            ${['Biên chế', 'Nhân viên', 'Thỉnh giảng'].map((c) => `<option value="${c}" ${fCategory === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
          <select id="s1-f-health">
            <option value="ALL" ${fHealth === 'ALL' ? 'selected' : ''}>Sức khoẻ: Tất cả</option>
            <option value="WEAK" ${fHealth === 'WEAK' ? 'selected' : ''}>❤️ Sức khoẻ yếu</option>
            <option value="NORMAL" ${fHealth === 'NORMAL' ? 'selected' : ''}>Bình thường</option>
          </select>
          <select id="s1-f-prio">
            <option value="ALL" ${fPrioRoom === 'ALL' ? 'selected' : ''}>Phòng ưu tiên: Tất cả</option>
            <option value="HAS" ${fPrioRoom === 'HAS' ? 'selected' : ''}>Có phòng ưu tiên</option>
            <option value="NONE" ${fPrioRoom === 'NONE' ? 'selected' : ''}>Không</option>
          </select>
          <select id="s1-f-sel">
            <option value="ALL" ${fSelected === 'ALL' ? 'selected' : ''}>Trạng thái chọn: Tất cả</option>
            <option value="SELECTED" ${fSelected === 'SELECTED' ? 'selected' : ''}>☑️ Đã chọn đưa sang Lọc</option>
            <option value="UNSELECTED" ${fSelected === 'UNSELECTED' ? 'selected' : ''}>☐ Chưa chọn (không lọc)</option>
          </select>
          <select id="s1-sort">
            <option value="code" ${tSortBy === 'code' ? 'selected' : ''}>Sắp xếp: Mã GV</option>
            <option value="ten" ${tSortBy === 'ten' ? 'selected' : ''}>Sắp xếp: Tên A–Z</option>
            <option value="subject" ${tSortBy === 'subject' ? 'selected' : ''}>Sắp xếp: Môn dạy</option>
            <option value="category" ${tSortBy === 'category' ? 'selected' : ''}>Sắp xếp: Phân loại</option>
          </select>
        </div>

        <div class="template-bar" style="margin-bottom:10px;justify-content:space-between">
          <div style="font-size:12.5px;color:#1e293b">
            ✅ Đã chọn đưa sang <strong>Ma trận &amp; Lọc 3 nhóm</strong>:
            <strong id="s1-sel-cnt" style="color:var(--primary)">${getSelectedIdSet().size}</strong> / ${masterDb.teachers.length} giáo viên
            <span style="color:#64748b;margin-left:8px">(Đang hiển thị <strong id="s1-shown-cnt">${list.length}</strong> GV)</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-xs btn-primary" id="s1-sel-all-btn" ${canEdit && masterDb.teachers.length ? '' : 'disabled'}>☑️ Chọn tất cả (${masterDb.teachers.length})</button>
            <button class="btn btn-xs btn-outline" id="s1-sel-none-btn" ${canEdit && masterDb.teachers.length ? '' : 'disabled'}>☐ Bỏ chọn tất cả</button>
            <button class="btn btn-xs btn-outline" id="s1-sel-filtered-btn" ${canEdit && list.length ? '' : 'disabled'}>☑️ Chọn theo bộ lọc</button>
            <button class="btn btn-xs btn-outline" id="s1-unsel-filtered-btn" ${canEdit && list.length ? '' : 'disabled'}>☐ Bỏ chọn theo bộ lọc</button>
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th class="c" style="width:44px">
                  <input type="checkbox" id="s1-select-all" title="Chọn / bỏ chọn tất cả giáo viên đang hiển thị" ${canEdit ? '' : 'disabled'} />
                </th>
                <th class="c" style="width:45px">STT</th>
                <th class="c" style="width:76px">MÃ GV</th>
                <th>HỌ ĐỆM</th>
                <th>TÊN</th>
                <th class="c">MÔN DẠY</th>
                <th class="c">VAI TRÒ</th>
                <th class="c">PHÂN LOẠI</th>
                <th class="c">SỨC KHOẺ</th>
                <th>PHÒNG ƯU TIÊN</th>
                <th class="c" style="width:110px">THAO TÁC</th>
              </tr>
            </thead>
            <tbody id="s1-tbody">${renderMasterTeacherRowsHtml(list, canEdit)}</tbody>
          </table>
        </div>
      </div>

      <div class="step-footer">
        <span></span>
        <button class="btn btn-primary" id="s1-next">Tiếp theo: Bước 2 — Hội đồng &amp; Tiêu đề →</button>
      </div>
    `;

    const tbody = document.getElementById('s1-tbody');
    bindMasterTableEvents(tbody, canEdit);
    updateStep1SelectionIndicators(list);

    const refreshTableInPlace = () => {
      const nextList = getFilteredMasterTeachers();
      const tb = document.getElementById('s1-tbody');
      const cntEl = document.getElementById('s1-shown-cnt');
      if (cntEl) cntEl.textContent = String(nextList.length);
      if (tb) {
        tb.innerHTML = renderMasterTeacherRowsHtml(nextList, canEdit);
        bindMasterTableEvents(tb, canEdit);
      }
      updateStep1SelectionIndicators(nextList);
    };

    const chkAll = document.getElementById('s1-select-all');
    if (chkAll) {
      chkAll.onchange = () => {
        if (!requirePerm('manage_master_teachers')) {
          updateStep1SelectionIndicators();
          return;
        }
        const vis = getFilteredMasterTeachers();
        const nextSet = getSelectedIdSet();
        vis.forEach((t) => {
          if (chkAll.checked) nextSet.add(t.id);
          else nextSet.delete(t.id);
        });
        setSelectedIdSet(nextSet);
        refreshTableInPlace();
      };
    }

    document.getElementById('s1-sel-all-btn').onclick = () => {
      if (!requirePerm('manage_master_teachers')) return;
      setSelectedIdSet(new Set(masterDb.teachers.map((t) => t.id)));
      refreshTableInPlace();
      toast(`Đã chọn tất cả ${masterDb.teachers.length} giáo viên đưa sang Ma trận & Lọc 3 nhóm.`);
    };

    document.getElementById('s1-sel-none-btn').onclick = () => {
      if (!requirePerm('manage_master_teachers')) return;
      setSelectedIdSet(new Set());
      refreshTableInPlace();
      toast('Đã bỏ chọn tất cả giáo viên — hãy tích chọn những giáo viên cần đưa sang Lọc 3 nhóm.');
    };

    document.getElementById('s1-sel-filtered-btn').onclick = () => {
      if (!requirePerm('manage_master_teachers')) return;
      const vis = getFilteredMasterTeachers();
      const nextSet = getSelectedIdSet();
      vis.forEach((t) => nextSet.add(t.id));
      setSelectedIdSet(nextSet);
      refreshTableInPlace();
      toast(`Đã chọn thêm ${vis.length} giáo viên theo bộ lọc hiện tại.`);
    };

    document.getElementById('s1-unsel-filtered-btn').onclick = () => {
      if (!requirePerm('manage_master_teachers')) return;
      const vis = getFilteredMasterTeachers();
      const nextSet = getSelectedIdSet();
      vis.forEach((t) => nextSet.delete(t.id));
      setSelectedIdSet(nextSet);
      refreshTableInPlace();
      toast(`Đã bỏ chọn ${vis.length} giáo viên theo bộ lọc hiện tại.`);
    };

    document.getElementById('s1-search').oninput = (e) => {
      teacherSearch = e.target.value;
      if (_searchDebounce) clearTimeout(_searchDebounce);
      _searchDebounce = setTimeout(refreshTableInPlace, 90);
    };
    const bindFilter = (id, setter) => {
      document.getElementById(id).onchange = (e) => {
        setter(e.target.value);
        refreshTableInPlace();
      };
    };
    bindFilter('s1-f-subj', (v) => (fSubject = v));
    bindFilter('s1-f-role', (v) => (fRole = v));
    bindFilter('s1-f-cat', (v) => (fCategory = v));
    bindFilter('s1-f-health', (v) => (fHealth = v));
    bindFilter('s1-f-prio', (v) => (fPrioRoom = v));
    bindFilter('s1-f-sel', (v) => (fSelected = v));
    bindFilter('s1-sort', (v) => (tSortBy = v));

    document.getElementById('s1-add-gv').onclick = () => {
      if (!requirePerm('manage_master_teachers')) return;
      openMasterTeacherModal(null);
    };

    document.getElementById('s1-dl-sample').onclick = async () => {
      const bytes = await bridge.generateBlankTeacherTemplateXlsx();
      downloadBlob(bytes, 'Mau_Danh_Sach_Giao_Vien_Toan_Truong.xlsx');
      toast('Đã tải file Excel mẫu 9 cột.');
    };

    document.getElementById('s1-export-xlsx').onclick = async () => {
      const bytes = await exportMasterRosterXlsx(masterDb.teachers);
      downloadBlob(bytes, 'Danh_Sach_Giao_Vien_Goc.xlsx');
      logAndSave('Xuất DS giáo viên gốc', `${masterDb.teachers.length} giáo viên`);
      toast('Đã xuất danh sách giáo viên gốc ra Excel.');
    };

    const dz = document.getElementById('s1-dropzone');
    const fi = document.getElementById('s1-file-inp');
    dz.onclick = () => {
      if (!requirePerm('manage_master_teachers')) return;
      fi.click();
    };
    dz.ondragover = (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (e.dataTransfer.files[0]) handleMasterFileUpload(e.dataTransfer.files[0]);
    };
    fi.onchange = () => {
      if (fi.files[0]) handleMasterFileUpload(fi.files[0]);
      fi.value = '';
    };

    document.getElementById('s1-next').onclick = () => {
      smartStep = 2;
      render();
    };
  }

  async function handleMasterFileUpload(file) {
    if (!requirePerm('manage_master_teachers')) return;
    try {
      const buf = await file.arrayBuffer();
      const parsed = await importMasterRosterXlsx(buf, file.name, masterDb.teachers);
      const { analysis } = parsed;

      openModal(
        `
        <h3 style="margin-top:0">Kiểm tra &amp; Xác nhận nhập Danh sách Giáo viên gốc</h3>
        <p style="font-size:13px;color:#475569">File: <strong>${esc(file.name)}</strong> (Sheet <code>${esc(parsed.sheetName)}</code>) · Đọc được <strong>${analysis.total}</strong> dòng.</p>
        <div class="kpi-grid">
          <div class="kpi-card ok"><div class="kpi-label">Giáo viên mới</div><div class="kpi-val">${analysis.brandNew.length}</div></div>
          <div class="kpi-card"><div class="kpi-label">Trùng khớp CSDL (cập nhật)</div><div class="kpi-val">${analysis.exactExistingMatches.length}</div></div>
          <div class="kpi-card warn"><div class="kpi-label">Trùng trong file</div><div class="kpi-val">${analysis.internalExactDup.length}</div></div>
          <div class="kpi-card ${analysis.sameNameDiffSubject.length ? 'warn' : ''}">
            <div class="kpi-label">Trùng tên khác môn</div><div class="kpi-val">${analysis.sameNameDiffSubject.length}</div>
          </div>
        </div>
        ${
          analysis.sameNameDiffSubject.length > 0
            ? `<div class="alert-box warn">
                ⚠️ Phát hiện giáo viên trùng tên nhưng khác bộ môn — hệ thống sẽ <strong>giữ nguyên cả hai và cấp Mã GV riêng biệt</strong>:<br/>
                ${analysis.sameNameDiffSubject.map((d) => `• <strong>${esc(d.fullName)}</strong> (${d.subjects.map(esc).join(' / ')})`).join('<br/>')}
              </div>`
            : ''
        }
        <div class="field" style="margin-top:10px">
          <label>Chọn phương thức lưu vào CSDL gốc</label>
          <select id="imp-strategy">
            <option value="upsert">Cập nhật GV đã có (theo tên + môn) &amp; thêm GV mới (Khuyên dùng)</option>
            <option value="append_new">Chỉ thêm GV mới, giữ nguyên GV cũ</option>
            <option value="replace_all">Thay thế toàn bộ DS giáo viên gốc bằng file mới (giữ nguyên hồ sơ lịch sử cũ)</option>
          </select>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
          <button class="btn btn-outline" id="m-cancel">Huỷ</button>
          <button class="btn btn-primary" id="m-apply">Xác nhận lưu CSDL gốc</button>
        </div>
      `,
        (box, close) => {
          box.querySelector('#m-cancel').onclick = close;
          box.querySelector('#m-apply').onclick = () => {
            const strategy = box.querySelector('#imp-strategy').value;
            const prevIds = new Set(masterDb.teachers.map((x) => x.id));
            const res = mergeMasterRoster(masterDb, parsed.rows, strategy);
            masterDb = res.db;
            if (strategy === 'replace_all') {
              smartExam.selectedTeacherIds = null;
            } else if (Array.isArray(smartExam.selectedTeacherIds)) {
              const selSet = new Set(smartExam.selectedTeacherIds);
              masterDb.teachers.forEach((t) => {
                if (!prevIds.has(t.id)) selSet.add(t.id);
              });
              smartExam.selectedTeacherIds = masterDb.teachers.filter((t) => selSet.has(t.id)).map((t) => t.id);
            }
            logAndSave('Nhập DS giáo viên gốc', `File ${file.name}: +${res.added} mới, ~${res.updated} cập nhật, tổng ${masterDb.teachers.length} GV`);
            close();
            render();
            toast(`Đã lưu ${masterDb.teachers.length} giáo viên vào CSDL gốc (+${res.added} mới, ${res.updated} cập nhật).`);
          };
        }
      );
    } catch (err) {
      console.error(err);
      toast(err.message || 'Lỗi khi đọc file danh sách giáo viên.', 'err');
    }
  }

  function openMasterTeacherModal(existing) {
    const isEdit = Boolean(existing);
    const t = existing || {
      ho: '',
      ten: '',
      subject: '',
      role: 'GT',
      category: 'Biên chế',
      healthLimited: false,
      allowedRoomNames: [],
      note: '',
    };
    openModal(
      `
      <h3 style="margin-top:0">${isEdit ? `Chỉnh sửa Giáo viên (${esc(t.code)})` : 'Thêm Giáo viên vào Dữ liệu gốc'}</h3>
      <div class="form-grid">
        <div class="field"><label>Họ và tên đệm</label><input type="text" id="mt-ho" value="${esc(t.ho)}" placeholder="VD: Nguyễn Văn" /></div>
        <div class="field"><label>Tên (in hoa)</label><input type="text" id="mt-ten" value="${esc(t.ten)}" placeholder="VD: AN" /></div>
        <div class="field"><label>Môn dạy / Chức năng</label><input type="text" id="mt-subj" value="${esc(t.subject)}" placeholder="VD: Toán, Ngữ văn, Học vụ..." /></div>
        <div class="field">
          <label>Vai trò</label>
          <select id="mt-role">
            <option value="GT" ${t.role === 'GT' ? 'selected' : ''}>GT — Giám thị</option>
            <option value="VP" ${t.role === 'VP' ? 'selected' : ''}>VP — Văn phòng</option>
            <option value="GS" ${t.role === 'GS' ? 'selected' : ''}>GS — Giám sát</option>
          </select>
        </div>
        <div class="field">
          <label>Phân loại hợp đồng</label>
          <select id="mt-cat">
            <option value="Biên chế" ${t.category === 'Biên chế' ? 'selected' : ''}>Biên chế</option>
            <option value="Nhân viên" ${t.category === 'Nhân viên' ? 'selected' : ''}>Nhân viên</option>
            <option value="Thỉnh giảng" ${t.category === 'Thỉnh giảng' ? 'selected' : ''}>Thỉnh giảng</option>
          </select>
        </div>
        <div class="field"><label>Phòng ưu tiên (cách nhau dấu phẩy)</label><input type="text" id="mt-rooms" value="${esc((t.allowedRoomNames || []).join(', '))}" placeholder="VD: P21, P22, P23" /></div>
        <div class="field" style="grid-column:1 / -1"><label>Ghi chú</label><input type="text" id="mt-note" value="${esc(t.note || '')}" /></div>
      </div>
      <div style="margin-top:10px">
        <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">
          <input type="checkbox" id="mt-health" ${t.healthLimited ? 'checked' : ''} /> ❤️ Giáo viên có sức khoẻ yếu (cần ưu tiên đúng phòng chỉ định)
        </label>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
        <button class="btn btn-outline" id="m-cancel">Huỷ</button>
        <button class="btn btn-primary" id="m-save">${isEdit ? 'Lưu thay đổi' : 'Thêm giáo viên'}</button>
      </div>
    `,
      (box, close) => {
        box.querySelector('#m-cancel').onclick = close;
        box.querySelector('#m-save').onclick = () => {
          const ho = box.querySelector('#mt-ho').value.trim();
          const ten = box.querySelector('#mt-ten').value.trim().toUpperCase();
          if (!ho && !ten) {
            toast('Vui lòng nhập Họ và Tên giáo viên.', 'warn');
            return;
          }
          const payload = normalizeMasterTeacherRecord(
            {
              ...t,
              ho,
              ten,
              subject: box.querySelector('#mt-subj').value.trim() || 'Khác',
              role: box.querySelector('#mt-role').value,
              category: box.querySelector('#mt-cat').value,
              healthLimited: box.querySelector('#mt-health').checked,
              allowedRoomsText: box.querySelector('#mt-rooms').value,
              note: box.querySelector('#mt-note').value,
              code: isEdit ? t.code : generateTeacherCode(masterDb),
            },
            masterDb
          );

          if (isEdit) {
            const idx = masterDb.teachers.findIndex((x) => x.id === t.id);
            if (idx >= 0) masterDb.teachers[idx] = payload;
            logAndSave('Sửa GV gốc', `${payload.code} - ${formatFullName(payload.ho, payload.ten)}`);
            toast('Đã cập nhật thông tin giáo viên.');
          } else {
            masterDb.teachers.push(payload);
            if (Array.isArray(smartExam.selectedTeacherIds)) {
              smartExam.selectedTeacherIds.push(payload.id);
            }
            logAndSave('Thêm GV gốc', `${payload.code} - ${formatFullName(payload.ho, payload.ten)}`);
            toast(`Đã thêm ${formatFullName(payload.ho, payload.ten)} (${payload.code}).`);
          }
          close();
          render();
        };
      }
    );
  }

  // ==========================================================================
  // S2: THÔNG TIN HỘI ĐỒNG THI & TIÊU ĐỀ BIỂU MẪU
  // ==========================================================================
  function renderStep2(main) {
    const canEdit = canPerform(smartMeta, 'edit_exam', smartExam);
    const info = smartExam.examInfo;
    const fc = smartExam.formConfig;

    main.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Bước 2: Thông tin Hội đồng thi &amp; Mẫu tiêu đề biểu mẫu</h2>
            <p class="card-desc">Thiết lập thông tin kỳ thi &amp; mẫu biểu in ấn. Có thể lưu thành mẫu để tái sử dụng hoặc tạo kỳ thi mới mà vẫn giữ nguyên DS giáo viên gốc.</p>
          </div>
          <button class="btn btn-sm btn-primary" id="s2-new-exam" ${canPerform(smartMeta, 'edit_templates', null) ? '' : 'disabled'}>🆕 Tạo kỳ thi mới (giữ nguyên DS GV gốc)</button>
        </div>

        <div class="template-bar">
          <strong style="font-size:13px">📑 Mẫu Hội đồng thi (${smartMeta.councilTemplates.length}):</strong>
          <select id="s2-tpl-sel" style="max-width:260px">
            <option value="">-- Chọn mẫu đã lưu --</option>
            ${smartMeta.councilTemplates.map((t) => `<option value="${t.id}">${esc(t.name)} (${esc(formatDateTimeVi(t.updatedAt))})</option>`).join('')}
          </select>
          <button class="btn btn-xs btn-outline" id="s2-tpl-apply" ${canEdit ? '' : 'disabled'}>Áp dụng mẫu</button>
          <button class="btn btn-xs btn-success" id="s2-tpl-save-new" ${canEdit ? '' : 'disabled'}>💾 Lưu làm mẫu mới</button>
          <button class="btn btn-xs btn-outline" id="s2-tpl-update" ${canEdit ? '' : 'disabled'}>✏️ Cập nhật mẫu chọn</button>
          <button class="btn btn-xs btn-ghost-danger" id="s2-tpl-del" ${canEdit ? '' : 'disabled'}>Xoá mẫu</button>
        </div>

        <h3 style="margin:14px 0 8px;font-size:14px;color:#1e3a8a">A. Thông tin chung kỳ thi</h3>
        <div class="form-grid">
          <div class="field"><label>Tên kỳ thi</label><input type="text" class="s2-info" data-k="examName" value="${esc(info.examName)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Tên Hội đồng thi</label><input type="text" class="s2-info" data-k="councilName" value="${esc(info.councilName)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Cơ quan chủ quản (Dòng 1)</label><input type="text" class="s2-info" data-k="orgLine1" value="${esc(info.orgLine1)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Đơn vị tổ chức (Dòng 2)</label><input type="text" class="s2-info" data-k="orgLine2" value="${esc(info.orgLine2)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Đơn vị tổ chức (Dòng 3 - tuỳ chọn)</label><input type="text" class="s2-info" data-k="orgLine3" value="${esc(info.orgLine3)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Năm học</label><input type="text" class="s2-info" data-k="schoolYear" value="${esc(info.schoolYear)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Thời gian tổ chức (hiển thị)</label><input type="text" class="s2-info" data-k="examPeriodText" value="${esc(info.examPeriodText)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Ngày bắt đầu</label><input type="date" class="s2-info" data-k="startDate" value="${esc(info.startDate)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Ngày kết thúc</label><input type="date" class="s2-info" data-k="endDate" value="${esc(info.endDate)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Người phụ trách phân công giám thị</label><input type="text" class="s2-info" data-k="managerName" value="${esc(info.managerName)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field" style="grid-column:1 / -1"><label>Quyết định đính kèm (hiển thị ngay dưới tiêu đề File 1B)</label><input type="text" id="s2-decisionText" class="s2-info" data-k="decisionText" value="${esc(info.decisionText ?? buildDefaultDecisionText(info))}" placeholder="VD: (đính kèm quyết định số .../QĐ-... ngày .../.../2026 của Giám đốc ...)" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field" style="grid-column:1 / -1"><label>Thông tin hiển thị bổ sung trên biểu mẫu</label><input type="text" class="s2-info" data-k="extraInfo" value="${esc(info.extraInfo)}" ${canEdit ? '' : 'disabled'} /></div>
        </div>

        <h3 style="margin:18px 0 8px;font-size:14px;color:#1e3a8a">B. Tùy chỉnh tiêu đề &amp; chữ ký biểu mẫu đầu ra</h3>
        <div class="form-grid">
          <div class="field"><label>Tiêu đề chính</label><input type="text" class="s2-fc" data-k="mainTitle" value="${esc(fc.mainTitle)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Tiêu đề phụ</label><input type="text" class="s2-fc" data-k="subTitle" value="${esc(fc.subTitle)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Tên đơn vị trên biểu mẫu</label><input type="text" class="s2-fc" data-k="unitName" value="${esc(fc.unitName)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Tên Hội đồng thi trên biểu mẫu</label><input type="text" class="s2-fc" data-k="councilTitle" value="${esc(fc.councilTitle)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Chức danh người lập bảng</label><input type="text" class="s2-fc" data-k="preparerTitle" value="${esc(fc.preparerTitle)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Họ tên người lập bảng</label><input type="text" class="s2-fc" data-k="preparerName" value="${esc(fc.preparerName)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Chức danh người ký duyệt</label><input type="text" class="s2-fc" data-k="signerTitle" value="${esc(fc.signerTitle)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Họ tên người ký duyệt</label><input type="text" class="s2-fc" data-k="signerName" value="${esc(fc.signerName)}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field" style="grid-column:1 / -1"><label>Chân trang biểu mẫu</label><input type="text" class="s2-fc" data-k="footerText" value="${esc(fc.footerText)}" ${canEdit ? '' : 'disabled'} /></div>
        </div>
      </div>

      <div class="step-footer">
        <button class="btn btn-outline" id="s2-prev">← Bước 1: DS Giáo viên gốc</button>
        <button class="btn btn-primary" id="s2-next">Tiếp theo: Bước 3 — Lịch thi OCR &amp; Xác nhận →</button>
      </div>
    `;

    main.querySelectorAll('.s2-info').forEach((inp) => {
      inp.oninput = () => {
        const key = inp.dataset.k;
        const prevAutoDecision = buildDefaultDecisionText(smartExam.examInfo);
        smartExam.examInfo[key] = inp.value;
        if (['orgLine1', 'orgLine2', 'orgLine3'].includes(key)) {
          bridge.syncOrgHeaderFromSmart(smartExam.examInfo);
          if (key === 'orgLine2' || key === 'orgLine3') {
            const curDec = (smartExam.examInfo.decisionText ?? '').trim();
            if (!curDec || curDec === prevAutoDecision) {
              const nextAuto = buildDefaultDecisionText(smartExam.examInfo);
              smartExam.examInfo.decisionText = nextAuto;
              const decInp = document.getElementById('s2-decisionText');
              if (decInp) decInp.value = nextAuto;
            }
          }
        }
        saveSmartExam(smartExam);
        if (bridge.onSmartStateMutated) bridge.onSmartStateMutated();
      };
    });
    main.querySelectorAll('.s2-fc').forEach((inp) => {
      inp.oninput = () => {
        smartExam.formConfig[inp.dataset.k] = inp.value;
        saveSmartExam(smartExam);
        if (bridge.onSmartStateMutated) bridge.onSmartStateMutated();
      };
    });

    document.getElementById('s2-new-exam').onclick = () => {
      if (!requirePerm('edit_templates')) return;
      if (smartExam.assignment && !smartExam.finalized?.locked) {
        archiveExamToHistory(smartMeta, smartExam, masterDb, 'Tự động lưu trước khi tạo kỳ thi mới');
      }
      smartExam = createEmptySmartExam(bridge.getAppMeta());
      ocrPreviewUrl = null;
      logAndSave('Tạo kỳ thi mới', `Giữ nguyên ${masterDb.teachers.length} GV gốc`);
      toast(`Đã tạo kỳ thi mới — giữ nguyên ${masterDb.teachers.length} giáo viên gốc và các mẫu đã lưu!`);
      render();
    };

    document.getElementById('s2-tpl-apply').onclick = () => {
      if (!requirePerm('edit_exam')) return;
      const tid = document.getElementById('s2-tpl-sel').value;
      const tpl = smartMeta.councilTemplates.find((t) => t.id === tid);
      if (!tpl) {
        toast('Vui lòng chọn mẫu muốn áp dụng.', 'warn');
        return;
      }
      smartExam.examInfo = { ...smartExam.examInfo, ...deepClone(tpl.examInfo) };
      if (!tpl.examInfo || tpl.examInfo.decisionText === undefined) {
        smartExam.examInfo.decisionText = buildDefaultDecisionText(smartExam.examInfo);
      }
      smartExam.formConfig = { ...smartExam.formConfig, ...deepClone(tpl.formConfig) };
      bridge.syncOrgHeaderFromSmart(smartExam.examInfo);
      logAndSave('Áp dụng mẫu Hội đồng', tpl.name);
      render();
      toast(`Đã áp dụng mẫu "${tpl.name}".`);
    };

    document.getElementById('s2-tpl-save-new').onclick = () => {
      if (!requirePerm('edit_templates')) return;
      openModal(
        `
        <h3 style="margin-top:0">Lưu làm Mẫu Hội đồng thi mới</h3>
        <div class="field"><label>Tên mẫu để chọn lại cho các kỳ sau</label><input id="tpl-name" type="text" value="${esc(info.councilName || info.examName)}" /></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
          <button class="btn btn-outline" id="m-cancel">Huỷ</button>
          <button class="btn btn-primary" id="m-save">Lưu mẫu</button>
        </div>
      `,
        (box, close) => {
          box.querySelector('#m-cancel').onclick = close;
          box.querySelector('#m-save').onclick = () => {
            const name = box.querySelector('#tpl-name').value.trim();
            if (!name) return;
            const saved = saveCouncilTemplate(smartMeta, name, smartExam.examInfo, smartExam.formConfig);
            logAndSave('Lưu mẫu Hội đồng', saved.name);
            close();
            render();
            toast(`Đã lưu mẫu "${saved.name}".`);
          };
        }
      );
    };

    document.getElementById('s2-tpl-update').onclick = () => {
      if (!requirePerm('edit_templates')) return;
      const tid = document.getElementById('s2-tpl-sel').value;
      if (!tid) {
        toast('Chọn một mẫu trong danh sách để cập nhật.', 'warn');
        return;
      }
      const saved = saveCouncilTemplate(smartMeta, null, smartExam.examInfo, smartExam.formConfig, tid);
      logAndSave('Cập nhật mẫu Hội đồng', saved?.name || tid);
      render();
      toast('Đã cập nhật mẫu đang chọn.');
    };

    document.getElementById('s2-tpl-del').onclick = () => {
      if (!requirePerm('edit_templates')) return;
      const tid = document.getElementById('s2-tpl-sel').value;
      if (!tid) return;
      smartMeta.councilTemplates = smartMeta.councilTemplates.filter((t) => t.id !== tid);
      logAndSave('Xoá mẫu Hội đồng', tid);
      render();
      toast('Đã xoá mẫu Hội đồng.');
    };

    document.getElementById('s2-prev').onclick = () => {
      smartStep = 1;
      render();
    };
    document.getElementById('s2-next').onclick = () => {
      smartStep = 3;
      render();
    };
  }

  // ==========================================================================
  // S3: PHÒNG THI & BUỔI THI (PDF / ẢNH AI OCR + CỔNG XÁC NHẬN BẮT BUỘC)
  // ==========================================================================
  function markShiftsUnconfirmed() {
    smartExam.shiftsConfirmed = false;
    smartExam.shifts.forEach((s) => (s.confirmed = false));
    persistAll();
  }

  function ensureRoomConfigs(shiftsList) {
    if (!smartExam.roomConfigs || typeof smartExam.roomConfigs !== 'object') {
      smartExam.roomConfigs = {};
    }
    const uniqueSet = new Set();
    (shiftsList || []).forEach((s) => (s.roomList || []).forEach((rn) => {
      const clean = String(rn || '').trim();
      if (clean) uniqueSet.add(clean);
    }));
    const sortedRooms = Array.from(uniqueSet).sort(compareRoomNames);
    sortedRooms.forEach((rn) => {
      if (!smartExam.roomConfigs[rn]) {
        smartExam.roomConfigs[rn] = { studentCount: 28, zone: '' };
      }
    });
    return sortedRooms;
  }

  function renderStep3(main) {
    const canEdit = canPerform(smartMeta, 'edit_schedule', smartExam);
    const imp = smartExam.scheduleImport || {};
    const shifts = smartExam.shifts || [];
    const activeRooms = ensureRoomConfigs(shifts);
    const totalStudents = activeRooms.reduce((sum, rn) => sum + (Number(smartExam.roomConfigs[rn]?.studentCount) || 0), 0);
    const avgStudents = activeRooms.length > 0 ? Math.round((totalStudents / activeRooms.length) * 10) / 10 : 0;

    main.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Bước 3: Nhận diện Lịch thi &amp; Phòng thi (PDF / Ảnh OCR + Xác nhận)</h2>
            <p class="card-desc">Upload lịch thi dạng <strong>PDF</strong> (văn bản hoặc scan) hoặc <strong>Hình ảnh (JPG, JPEG, PNG)</strong>. Người quản lý <strong>bắt buộc kiểm tra &amp; xác nhận</strong> trước khi sang bước lọc giám thị.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm btn-outline" id="s3-paste-btn" ${canEdit ? '' : 'disabled'}>📋 Dán lịch thi thủ công</button>
            <button class="btn btn-sm btn-outline" id="s3-add-shift" ${canEdit ? '' : 'disabled'}>+ Thêm ca thi</button>
          </div>
        </div>

        <div class="grid-2">
          <div>
            <div class="dropzone" id="s3-dropzone">
              <div class="dropzone-title">📄 Kéo thả hoặc bấm chọn file Lịch thi (.pdf, .jpg, .jpeg, .png)</div>
              <div class="dropzone-sub">Tự động nhận diện Ngày thi, Thứ, Buổi (Sáng/Chiều/Tối), Môn thi, Khối, Giờ thi &amp; Số phòng.</div>
              <input type="file" id="s3-file-inp" accept=".pdf,.jpg,.jpeg,.png,image/*,application/pdf" hidden />
            </div>

            ${
              ocrStatusText
                ? `<div class="alert-box info" style="margin-top:10px">
                    <div>⏳ ${esc(ocrStatusText)}</div>
                    <div class="progress-track" style="margin-top:6px"><div class="progress-fill" style="width:${ocrProgressPct}%"></div></div>
                  </div>`
                : ''
            }

            ${
              imp.fileName
                ? `<div style="margin-top:8px;font-size:12.5px;color:#475569">
                    📎 File gần nhất: <strong>${esc(imp.fileName)}</strong> (${Math.round((imp.fileSize || 0) / 1024)} KB · Bộ máy: <code>${esc(imp.ocrEngine || 'manual')}</code>)
                  </div>`
                : ''
            }

            <details style="margin-top:10px">
              <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:#475569">⚙️ Văn bản nhận diện được &amp; Cấu hình Gemini Vision AI (tuỳ chọn)</summary>
              <div style="margin-top:8px">
                <div class="field" style="margin-bottom:8px">
                  <label>Gemini API Key (tuỳ chọn — bỏ trống sẽ dùng OCR miễn phí trên trình duyệt)</label>
                  <input type="password" id="s3-gemini-key" value="${esc(smartMeta.aiSettings?.geminiApiKey || '')}" placeholder="AIza..." />
                </div>
                <div class="field">
                  <label>Nội dung text OCR trích xuất (có thể chỉnh sửa rồi bấm Phân tích lại)</label>
                  <textarea id="s3-raw-text" rows="5" ${canEdit ? '' : 'disabled'}>${esc(imp.rawOcrText || '')}</textarea>
                </div>
                <button class="btn btn-xs btn-outline" id="s3-reparse-raw" style="margin-top:6px" ${canEdit ? '' : 'disabled'}>🔄 Phân tích lại thành danh sách ca thi</button>
              </div>
            </details>
          </div>

          <div class="ocr-preview-box">
            ${
              ocrPreviewUrl
                ? `<img src="${esc(ocrPreviewUrl)}" alt="Ảnh lịch thi đã tải lên" style="max-width:100%;max-height:260px;object-fit:contain;border-radius:8px;border:1px solid #cbd5e1" />`
                : `<div style="color:#64748b;font-size:13px;text-align:center;padding:30px">
                    ${imp.fileType?.includes('pdf') ? '📑 Đã nạp file PDF lịch thi. Kiểm tra và chỉnh sửa các ca ở bảng bên dưới.' : '🖼️ Ảnh chụp lịch thi sẽ hiển thị xem trước tại đây để đối chiếu trực tiếp với bảng OCR.'}
                  </div>`
            }
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Bảng chuẩn hoá các Ca thi (${shifts.length} ca)</h2>
            <p class="card-desc">Kiểm tra, sửa Ngày, Thứ, Buổi, Môn, Khối, Giờ, Số phòng / Danh sách phòng (tự động bỏ qua P13 nếu không sử dụng).</p>
          </div>
          <div>
            ${
              smartExam.shiftsConfirmed && shifts.length > 0
                ? `<span class="badge badge-green" style="font-size:13px;padding:6px 12px">✅ ĐÃ XÁC NHẬN LỊCH THI (${shifts.length} ca)</span>`
                : `<span class="badge badge-danger" style="font-size:13px;padding:6px 12px">⛔ CHƯA XÁC NHẬN — Không thể dùng dữ liệu chưa xác nhận để lọc</span>`
            }
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th class="c" style="width:42px">STT</th>
                <th style="width:110px">NGÀY THI</th>
                <th style="width:115px">THỨ</th>
                <th style="width:100px">BUỔI</th>
                <th>MÔN THI</th>
                <th style="width:92px">KHỐI LỚP</th>
                <th style="width:82px">GIỜ BĐ</th>
                <th style="width:82px">GIỜ KT</th>
                <th class="c" style="width:76px">SỐ PHÒNG</th>
                <th>DANH SÁCH PHÒNG</th>
                <th class="c" style="width:62px">XOÁ</th>
              </tr>
            </thead>
            <tbody>
              ${
                shifts.length === 0
                  ? `<tr><td colspan="11" class="c" style="padding:20px;color:#64748b">Chưa có ca thi nào. Hãy upload file PDF/Ảnh, dán lịch thi hoặc bấm "+ Thêm ca thi".</td></tr>`
                  : shifts
                      .map(
                        (s, idx) => `
                  <tr>
                    <td class="c">${idx + 1}</td>
                    <td><input type="text" class="sh-edit" data-sid="${s.id}" data-k="date" value="${esc(s.date)}" placeholder="15/12/2026" ${canEdit ? '' : 'disabled'} /></td>
                    <td>
                      <select class="sh-edit" data-sid="${s.id}" data-k="weekday" ${canEdit ? '' : 'disabled'}>
                        ${['Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy', 'Chủ Nhật'].map((wd) => `<option value="${wd}" ${s.weekday === wd ? 'selected' : ''}>${wd}</option>`).join('')}
                      </select>
                    </td>
                    <td>
                      <select class="sh-edit" data-sid="${s.id}" data-k="periodOfDay" ${canEdit ? '' : 'disabled'}>
                        ${['Sáng', 'Chiều', 'Tối'].map((p) => `<option value="${p}" ${s.periodOfDay === p ? 'selected' : ''}>${p}</option>`).join('')}
                      </select>
                    </td>
                    <td><input type="text" class="sh-edit" data-sid="${s.id}" data-k="subject" value="${esc(s.subject)}" ${canEdit ? '' : 'disabled'} /></td>
                    <td><input type="text" class="sh-edit" data-sid="${s.id}" data-k="grade" value="${esc(s.grade || '')}" placeholder="Khối 12" ${canEdit ? '' : 'disabled'} /></td>
                    <td><input type="text" class="sh-edit" data-sid="${s.id}" data-k="startTime" value="${esc(s.startTime || '')}" ${canEdit ? '' : 'disabled'} /></td>
                    <td><input type="text" class="sh-edit" data-sid="${s.id}" data-k="endTime" value="${esc(s.endTime || '')}" ${canEdit ? '' : 'disabled'} /></td>
                    <td class="c"><input type="number" min="1" max="80" class="sh-room-cnt" data-sid="${s.id}" value="${s.roomCount || s.roomList?.length || 1}" ${canEdit ? '' : 'disabled'} /></td>
                    <td><input type="text" class="sh-room-list" data-sid="${s.id}" value="${esc((s.roomList || []).join(', '))}" ${canEdit ? '' : 'disabled'} /></td>
                    <td class="c"><button class="btn btn-xs btn-ghost-danger sh-del" data-sid="${s.id}" ${canEdit ? '' : 'disabled'}>Xoá</button></td>
                  </tr>
                `
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>

        <div style="margin-top:14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <label for="s3-excluded-rooms" style="font-size:12.5px;font-weight:600;color:#475569">Phòng không sử dụng (bỏ qua):</label>
            <input type="text" id="s3-excluded-rooms" value="${esc(bridge.getAppMeta().excludedRoomNumbers ?? '13')}" placeholder="VD: 13 hoặc 13, 25" style="width:130px" ${canEdit ? '' : 'disabled'} />
            <button class="btn btn-xs btn-outline" id="s3-apply-excluded" ${!canEdit || shifts.length === 0 ? 'disabled' : ''}>Áp dụng lại DS phòng</button>
          </div>
          <button class="btn btn-success" id="s3-confirm-shifts" ${!canEdit || shifts.length === 0 ? 'disabled' : ''}>
            ✅ Xác nhận Lịch thi chính thức (${shifts.length} ca)
          </button>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">🏫 Quản lý Số lượng Phòng thi &amp; Số lượng Thí sinh mỗi phòng</h2>
            <p class="card-desc">Thiết lập tổng số phòng thi và sĩ số thí sinh từng phòng — dữ liệu tự động đồng bộ vào File 1B (Tổng HS), File 2 (Số đề thi), File 3 (Thu bài) và File 4 (Điểm danh).</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <label class="btn btn-sm btn-outline file-btn" title="Nhập danh sách phòng và sĩ số từ file Excel/CSV">
              📥 Nhập phòng &amp; sĩ số (.xlsx/.csv)
              <input type="file" id="s3-import-rooms-file" accept=".xlsx,.xls,.csv,.txt" hidden ${canEdit ? '' : 'disabled'} />
            </label>
            <button class="btn btn-sm btn-outline" id="s3-paste-counts" ${!canEdit || activeRooms.length === 0 ? 'disabled' : ''}>📋 Dán cột sĩ số từ Excel</button>
            <button class="btn btn-sm btn-primary" id="s3-add-room" ${!canEdit || shifts.length === 0 ? 'disabled' : ''}>+ Thêm phòng thi</button>
          </div>
        </div>

        <div class="kpi-grid">
          <div class="kpi-card ok">
            <div class="kpi-label">Tổng số phòng thi</div>
            <div class="kpi-val" id="s3-kpi-room-count">${activeRooms.length}</div>
            <div class="kpi-sub">Đã loại trừ phòng: ${esc(bridge.getAppMeta().excludedRoomNumbers || 'Không')}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Tổng số thí sinh</div>
            <div class="kpi-val" id="s3-kpi-student-total">${totalStudents}</div>
            <div class="kpi-sub">Dùng tính số đề &amp; bảng điểm danh</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Trung bình / phòng</div>
            <div class="kpi-val" id="s3-kpi-student-avg">${avgStudents}</div>
            <div class="kpi-sub">Thí sinh / phòng thi</div>
          </div>
        </div>

        <div class="template-bar" style="margin-bottom:12px">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <strong style="font-size:12.5px">⚡ Tạo nhanh số phòng cho tất cả ca:</strong>
            <input type="number" id="s3-quick-room-cnt" min="1" max="100" value="${activeRooms.length || 40}" style="width:78px" ${canEdit ? '' : 'disabled'} />
            <button class="btn btn-xs btn-primary" id="s3-apply-quick-rooms" ${!canEdit || shifts.length === 0 ? 'disabled' : ''}>Áp dụng số phòng</button>
          </div>
          <span style="color:#cbd5e1">|</span>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <strong style="font-size:12.5px">👥 Sĩ số mặc định tất cả phòng:</strong>
            <input type="number" id="s3-bulk-student-cnt" min="0" max="120" value="28" style="width:74px" ${canEdit ? '' : 'disabled'} />
            <button class="btn btn-xs btn-outline" id="s3-apply-bulk-students" ${!canEdit || activeRooms.length === 0 ? 'disabled' : ''}>Áp dụng tất cả</button>
          </div>
        </div>

        <div class="table-wrap" style="max-height:380px">
          <table class="data-table">
            <thead>
              <tr>
                <th class="c" style="width:54px">STT</th>
                <th style="width:150px">TÊN PHÒNG THI</th>
                <th class="c" style="width:165px">SỐ LƯỢNG THÍ SINH</th>
                <th>KHU VỰC / DÃY / TẦNG (GHI CHÚ)</th>
                <th class="c" style="width:90px">THAO TÁC</th>
              </tr>
            </thead>
            <tbody>
              ${
                activeRooms.length === 0
                  ? `<tr><td colspan="5" class="c" style="padding:18px;color:#64748b">Chưa có phòng thi nào. Hãy thêm ít nhất 1 ca thi ở bảng trên để hiển thị danh sách phòng và sĩ số thí sinh.</td></tr>`
                  : activeRooms
                      .map((rn, idx) => {
                        const cfg = smartExam.roomConfigs[rn] || { studentCount: 28, zone: '' };
                        return `<tr>
                          <td class="c">${idx + 1}</td>
                          <td><strong>${esc(rn)}</strong></td>
                          <td class="c">
                            <input type="number" min="0" max="150" class="s3-rm-stu" data-rm="${esc(rn)}" value="${Number(cfg.studentCount) ?? 28}" style="width:96px;text-align:center;font-weight:700" ${canEdit ? '' : 'disabled'} />
                          </td>
                          <td>
                            <input type="text" class="s3-rm-zone" data-rm="${esc(rn)}" value="${esc(cfg.zone || '')}" placeholder="VD: Tầng trệt / Dãy A..." ${canEdit ? '' : 'disabled'} />
                          </td>
                          <td class="c">
                            <button class="btn btn-xs btn-ghost-danger s3-rm-del" data-rm="${esc(rn)}" title="Xoá phòng này khỏi tất cả các ca thi" ${canEdit ? '' : 'disabled'}>Xoá</button>
                          </td>
                        </tr>`;
                      })
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>

      <div class="step-footer">
        <button class="btn btn-outline" id="s3-prev">← Bước 2: Thông tin Hội đồng</button>
        <button class="btn btn-primary" id="s3-next">Tiếp theo: Bước 4 — Ma trận &amp; Lọc Giám thị →</button>
      </div>
    `;

    const dz = document.getElementById('s3-dropzone');
    const fi = document.getElementById('s3-file-inp');
    dz.onclick = () => {
      if (!requirePerm('edit_schedule')) return;
      fi.click();
    };
    dz.ondragover = (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (e.dataTransfer.files[0]) handleScheduleFileUpload(e.dataTransfer.files[0]);
    };
    fi.onchange = () => {
      if (fi.files[0]) handleScheduleFileUpload(fi.files[0]);
      fi.value = '';
    };

    const gKeyInp = document.getElementById('s3-gemini-key');
    if (gKeyInp) {
      gKeyInp.onchange = () => {
        smartMeta.aiSettings.geminiApiKey = gKeyInp.value.trim();
        saveSmartMeta(smartMeta);
        if (bridge.onSmartStateMutated) bridge.onSmartStateMutated();
      };
    }

    document.getElementById('s3-reparse-raw').onclick = () => {
      if (!requirePerm('edit_schedule')) return;
      const raw = document.getElementById('s3-raw-text').value;
      smartExam.scheduleImport.rawOcrText = raw;
      const parsedShifts = parseScheduleTextToShifts(raw, {
        excludedSpec: bridge.getAppMeta().excludedRoomNumbers ?? '13',
        source: 'ocr',
      });
      if (parsedShifts.length === 0) {
        toast('Chưa tách được dòng ca thi nào. Kiểm tra định dạng mỗi dòng gồm Thứ/Ngày + Buổi + Môn + Số phòng.', 'warn');
        return;
      }
      smartExam.shifts = parsedShifts;
      markShiftsUnconfirmed();
      logAndSave('Phân tích lại OCR', `${parsedShifts.length} ca (chờ xác nhận)`);
      render();
      toast(`Đã tách ${parsedShifts.length} ca thi (vui lòng kiểm tra và bấm Xác nhận).`);
    };

    document.getElementById('s3-paste-btn').onclick = () => {
      if (!requirePerm('edit_schedule')) return;
      openModal(
        `
        <h3 style="margin-top:0">Dán nhanh Bảng lịch thi</h3>
        <p style="font-size:13px;color:#475569">Mỗi ca 1 dòng. Ví dụ:<br/><code>15/12/2026 | Thứ Hai | Sáng | Toán | Khối 12 | 07:30-09:00 | 10 phòng</code><br/><code>15/12/2026 | Thứ Hai | Chiều | Ngữ văn | Khối 12 | 13:30-15:00 | 10 phòng</code></p>
        <textarea id="paste-sched-txt" rows="7" style="width:100%"></textarea>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
          <button class="btn btn-outline" id="m-cancel">Huỷ</button>
          <button class="btn btn-primary" id="m-parse">Nhận diện thành ca thi</button>
        </div>
      `,
        (box, close) => {
          box.querySelector('#m-cancel').onclick = close;
          box.querySelector('#m-parse').onclick = () => {
            const raw = box.querySelector('#paste-sched-txt').value;
            const res = parseScheduleTextToShifts(raw, {
              excludedSpec: bridge.getAppMeta().excludedRoomNumbers ?? '13',
              source: 'paste',
            });
            if (res.length === 0) {
              toast('Không nhận diện được ca thi từ nội dung vừa dán.', 'warn');
              return;
            }
            smartExam.scheduleImport = {
              fileName: 'Nhập/dán thủ công',
              fileType: 'text/plain',
              fileSize: raw.length,
              uploadedAt: new Date().toISOString(),
              rawOcrText: raw,
              ocrEngine: 'manual-paste',
              pageCount: 1,
            };
            smartExam.shifts = res;
            markShiftsUnconfirmed();
            close();
            render();
            toast(`Đã tách ${res.length} ca thi — vui lòng kiểm tra và bấm Xác nhận.`);
          };
        }
      );
    };

    document.getElementById('s3-add-shift').onclick = () => {
      if (!requirePerm('edit_schedule')) return;
      const roomList = expandRoomListFromCount(10, bridge.getAppMeta().excludedRoomNumbers ?? '13');
      smartExam.shifts.push({
        id: nextId('shift'),
        date: smartExam.examInfo.startDate ? smartExam.examInfo.startDate.split('-').reverse().join('/') : '15/12/2026',
        weekday: 'Thứ Hai',
        periodOfDay: 'Sáng',
        subject: 'Toán',
        grade: 'Khối 12',
        startTime: '07:30',
        endTime: '09:00',
        roomCount: roomList.length,
        roomList,
        note: '',
        source: 'manual',
        confirmed: false,
      });
      markShiftsUnconfirmed();
      render();
    };

    main.querySelectorAll('.sh-edit').forEach((el) => {
      el.onchange = () => {
        const s = smartExam.shifts.find((x) => x.id === el.dataset.sid);
        if (!s) return;
        s[el.dataset.k] = el.value.trim();
        markShiftsUnconfirmed();
        render();
      };
    });

    main.querySelectorAll('.sh-room-cnt').forEach((el) => {
      el.onchange = () => {
        const s = smartExam.shifts.find((x) => x.id === el.dataset.sid);
        if (!s) return;
        const n = Math.max(1, parseInt(el.value, 10) || 1);
        s.roomList = expandRoomListFromCount(n, bridge.getAppMeta().excludedRoomNumbers ?? '13');
        s.roomCount = s.roomList.length;
        markShiftsUnconfirmed();
        render();
      };
    });

    main.querySelectorAll('.sh-room-list').forEach((el) => {
      el.onchange = () => {
        const s = smartExam.shifts.find((x) => x.id === el.dataset.sid);
        if (!s) return;
        s.roomList = parseRoomListInput(el.value, s.roomCount || 10, bridge.getAppMeta().excludedRoomNumbers ?? '13');
        s.roomCount = s.roomList.length;
        markShiftsUnconfirmed();
        render();
      };
    });

    main.querySelectorAll('.sh-del').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('edit_schedule')) return;
        smartExam.shifts = smartExam.shifts.filter((x) => x.id !== btn.dataset.sid);
        markShiftsUnconfirmed();
        render();
      };
    });

    const exInp = document.getElementById('s3-excluded-rooms');
    if (exInp) {
      exInp.onchange = () => {
        if (!requirePerm('edit_schedule')) return;
        bridge.getAppMeta().excludedRoomNumbers = exInp.value.trim();
        persistAll();
      };
    }

    const exApplyBtn = document.getElementById('s3-apply-excluded');
    if (exApplyBtn) {
      exApplyBtn.onclick = () => {
        if (!requirePerm('edit_schedule')) return;
        const spec = (exInp?.value || '').trim();
        bridge.getAppMeta().excludedRoomNumbers = spec;
        smartExam.shifts.forEach((s) => {
          const cnt = Math.max(1, Number(s.roomCount || s.roomList?.length || 1));
          s.roomList = expandRoomListFromCount(cnt, spec);
          s.roomCount = s.roomList.length;
        });
        markShiftsUnconfirmed();
        render();
        toast(`Đã cập nhật bỏ qua phòng "${spec || '(không)'}" cho ${smartExam.shifts.length} ca thi.`);
      };
    }

    document.getElementById('s3-confirm-shifts').onclick = () => {
      if (!requirePerm('edit_schedule')) return;
      if (smartExam.shifts.length === 0) return;
      smartExam.shifts.forEach((s) => (s.confirmed = true));
      smartExam.shiftsConfirmed = true;
      smartExam.confirmedAt = new Date().toISOString();
      logAndSave('Xác nhận lịch thi', `${smartExam.shifts.length} ca thi chính thức`);
      render();
      toast(`Đã xác nhận ${smartExam.shifts.length} ca thi! Đã mở khoá Bước 4 (Lọc Giám thị).`);
    };

    // Room Count & Per-Room Student Count Event Handlers
    const refreshRoomKpis = () => {
      const curRooms = ensureRoomConfigs(smartExam.shifts);
      const sum = curRooms.reduce((acc, rn) => acc + (Number(smartExam.roomConfigs[rn]?.studentCount) || 0), 0);
      const avg = curRooms.length > 0 ? Math.round((sum / curRooms.length) * 10) / 10 : 0;
      const elCnt = document.getElementById('s3-kpi-room-count');
      const elSum = document.getElementById('s3-kpi-student-total');
      const elAvg = document.getElementById('s3-kpi-student-avg');
      if (elCnt) elCnt.textContent = String(curRooms.length);
      if (elSum) elSum.textContent = String(sum);
      if (elAvg) elAvg.textContent = String(avg);
    };

    main.querySelectorAll('.s3-rm-stu').forEach((inp) => {
      inp.oninput = () => {
        if (!requirePerm('edit_schedule')) return;
        const rn = inp.dataset.rm;
        if (!smartExam.roomConfigs[rn]) smartExam.roomConfigs[rn] = { studentCount: 28, zone: '' };
        smartExam.roomConfigs[rn].studentCount = Math.max(0, parseInt(inp.value, 10) || 0);
        refreshRoomKpis();
        persistAll();
      };
    });

    main.querySelectorAll('.s3-rm-zone').forEach((inp) => {
      inp.onchange = () => {
        if (!requirePerm('edit_schedule')) return;
        const rn = inp.dataset.rm;
        if (!smartExam.roomConfigs[rn]) smartExam.roomConfigs[rn] = { studentCount: 28, zone: '' };
        smartExam.roomConfigs[rn].zone = inp.value.trim();
        persistAll();
      };
    });

    main.querySelectorAll('.s3-rm-del').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('edit_schedule')) return;
        const rn = btn.dataset.rm;
        smartExam.shifts.forEach((s) => {
          s.roomList = (s.roomList || []).filter((x) => x !== rn);
          s.roomCount = s.roomList.length;
        });
        delete smartExam.roomConfigs[rn];
        markShiftsUnconfirmed();
        render();
        toast(`Đã xoá phòng ${rn} khỏi tất cả các ca thi.`);
      };
    });

    const btnQuickRooms = document.getElementById('s3-apply-quick-rooms');
    if (btnQuickRooms) {
      btnQuickRooms.onclick = () => {
        if (!requirePerm('edit_schedule')) return;
        const cnt = Math.max(1, Math.min(100, parseInt(document.getElementById('s3-quick-room-cnt')?.value, 10) || 1));
        const spec = (document.getElementById('s3-excluded-rooms')?.value || '').trim();
        bridge.getAppMeta().excludedRoomNumbers = spec;
        const generated = expandRoomListFromCount(cnt, spec);
        smartExam.shifts.forEach((s) => {
          s.roomList = [...generated];
          s.roomCount = generated.length;
        });
        ensureRoomConfigs(smartExam.shifts);
        markShiftsUnconfirmed();
        render();
        toast(`Đã áp dụng ${generated.length} phòng thi cho tất cả ${smartExam.shifts.length} ca thi!`);
      };
    }

    const btnBulkStu = document.getElementById('s3-apply-bulk-students');
    if (btnBulkStu) {
      btnBulkStu.onclick = () => {
        if (!requirePerm('edit_schedule')) return;
        const val = Math.max(0, parseInt(document.getElementById('s3-bulk-student-cnt')?.value, 10) || 0);
        const curRooms = ensureRoomConfigs(smartExam.shifts);
        curRooms.forEach((rn) => {
          smartExam.roomConfigs[rn].studentCount = val;
        });
        persistAll();
        render();
        toast(`Đã đặt sĩ số ${val} thí sinh cho tất cả ${curRooms.length} phòng thi.`);
      };
    }

    const btnAddRoom = document.getElementById('s3-add-room');
    if (btnAddRoom) {
      btnAddRoom.onclick = () => {
        if (!requirePerm('edit_schedule')) return;
        const curRooms = ensureRoomConfigs(smartExam.shifts);
        let maxNum = 0;
        curRooms.forEach((rn) => {
          const m = String(rn).match(/(\d+)/);
          if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
        });
        const newName = `P${String(maxNum + 1).padStart(2, '0')}`;
        smartExam.shifts.forEach((s) => {
          if (!s.roomList) s.roomList = [];
          if (!s.roomList.includes(newName)) s.roomList.push(newName);
          s.roomCount = s.roomList.length;
        });
        smartExam.roomConfigs[newName] = { studentCount: 28, zone: '' };
        markShiftsUnconfirmed();
        render();
        toast(`Đã thêm phòng thi ${newName}.`);
      };
    }

    const btnPasteCounts = document.getElementById('s3-paste-counts');
    if (btnPasteCounts) {
      btnPasteCounts.onclick = () => {
        if (!requirePerm('edit_schedule')) return;
        const curRooms = ensureRoomConfigs(smartExam.shifts);
        openModal(
          `
          <h3 style="margin-top:0">📋 Dán nhanh cột Số lượng thí sinh từ Excel</h3>
          <p style="font-size:13px;color:#475569">Copy cột sĩ số từ Excel (mỗi dòng 1 số, hoặc cách nhau bằng dấu phẩy) để áp dụng lần lượt cho <strong>${curRooms.length} phòng</strong> (${esc(curRooms[0] || '')} → ${esc(curRooms[curRooms.length - 1] || '')}):</p>
          <textarea id="s3-paste-stu-ta" rows="8" placeholder="28\n30\n27\n29..."></textarea>
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
            <button class="btn btn-outline" id="m-cancel">Huỷ</button>
            <button class="btn btn-primary" id="m-apply">Áp dụng sĩ số</button>
          </div>
        `,
          (box, close) => {
            box.querySelector('#m-cancel').onclick = close;
            box.querySelector('#m-apply').onclick = () => {
              const raw = box.querySelector('#s3-paste-stu-ta').value || '';
              const nums = raw
                .split(/[\r\n,;\t\s]+/)
                .map((x) => parseInt(x.trim(), 10))
                .filter((n) => Number.isFinite(n) && n >= 0);
              if (nums.length === 0) {
                toast('Không tìm thấy số lượng thí sinh hợp lệ.', 'warn');
                return;
              }
              const applied = Math.min(nums.length, curRooms.length);
              for (let i = 0; i < applied; i++) {
                smartExam.roomConfigs[curRooms[i]].studentCount = nums[i];
              }
              persistAll();
              close();
              render();
              toast(`Đã cập nhật sĩ số cho ${applied}/${curRooms.length} phòng thi!`);
            };
          }
        );
      };
    }

    const inpImportRooms = document.getElementById('s3-import-rooms-file');
    if (inpImportRooms) {
      inpImportRooms.onchange = async () => {
        const file = inpImportRooms.files?.[0];
        inpImportRooms.value = '';
        if (!file || !requirePerm('edit_schedule')) return;
        try {
          const buf = await file.arrayBuffer();
          const imported = await importRoomsFromExcel(buf, file.name);
          if (!imported || imported.length === 0) {
            toast('Không đọc được danh sách phòng và sĩ số từ file này.', 'warn');
            return;
          }
          const names = imported.map((r) => String(r.name || '').trim()).filter(Boolean);
          imported.forEach((r) => {
            const rn = String(r.name || '').trim();
            if (!rn) return;
            smartExam.roomConfigs[rn] = {
              studentCount: Number.isFinite(Number(r.studentCount)) ? Number(r.studentCount) : 28,
              zone: String(r.zone || ''),
            };
          });
          if (smartExam.shifts.length > 0 && names.length > 0) {
            smartExam.shifts.forEach((s) => {
              s.roomList = [...names];
              s.roomCount = names.length;
            });
          }
          markShiftsUnconfirmed();
          render();
          toast(`Đã nhập ${names.length} phòng thi kèm sĩ số từ "${file.name}"!`);
        } catch (err) {
          toast(err.message || 'Lỗi khi nhập file phòng thi.', 'err');
        }
      };
    }

    document.getElementById('s3-prev').onclick = () => {
      smartStep = 2;
      render();
    };
    document.getElementById('s3-next').onclick = () => {
      if (!smartExam.shiftsConfirmed || smartExam.shifts.length === 0) {
        toast('Bắt buộc kiểm tra và bấm "✅ Xác nhận Lịch thi chính thức" trước khi lọc giám thị!', 'warn');
      }
      smartStep = 4;
      render();
    };
  }

  async function handleScheduleFileUpload(file) {
    if (!requirePerm('edit_schedule')) return;
    const lower = file.name.toLowerCase();
    const isPdf = lower.endsWith('.pdf') || file.type === 'application/pdf';
    const isImg = /\.(jpe?g|png|webp)$/i.test(lower) || file.type.startsWith('image/');

    if (!isPdf && !isImg) {
      toast('Chỉ hỗ trợ file lịch thi dạng PDF hoặc hình ảnh (JPG, JPEG, PNG).', 'warn');
      return;
    }

    if (ocrPreviewUrl) {
      URL.revokeObjectURL(ocrPreviewUrl);
      ocrPreviewUrl = null;
    }
    if (isImg) {
      ocrPreviewUrl = URL.createObjectURL(file);
    }

    ocrProgressPct = 10;
    ocrStatusText = isPdf ? `Đang phân tích PDF "${file.name}"...` : `Đang chạy OCR nhận diện ảnh "${file.name}"...`;
    render();

    const onProg = (pct, msg) => {
      ocrProgressPct = pct;
      ocrStatusText = msg || ocrStatusText;
      const bar = document.querySelector('#smart-main .progress-fill');
      const txt = document.querySelector('#smart-main .alert-box.info > div');
      if (bar) bar.style.width = `${pct}%`;
      if (txt) txt.textContent = `⏳ ${ocrStatusText}`;
    };

    try {
      let extracted;
      if (isPdf) {
        const buf = await file.arrayBuffer();
        extracted = await extractScheduleFromPdf(buf, onProg);
      } else {
        extracted = await extractScheduleFromImage(file, onProg, {
          geminiApiKey: smartMeta.aiSettings?.geminiApiKey || '',
        });
      }

      ocrStatusText = '';
      ocrProgressPct = 0;

      const parsedShifts = parseScheduleTextToShifts(extracted.rawText, {
        excludedSpec: bridge.getAppMeta().excludedRoomNumbers ?? '13',
        source: isPdf ? 'pdf' : 'ocr',
      });

      smartExam.scheduleImport = {
        fileName: file.name,
        fileType: file.type || (isPdf ? 'application/pdf' : 'image/png'),
        fileSize: file.size,
        uploadedAt: new Date().toISOString(),
        rawOcrText: extracted.rawText,
        ocrEngine: extracted.engine,
        pageCount: extracted.pageCount || 1,
      };
      if (parsedShifts.length > 0) {
        smartExam.shifts = parsedShifts;
        markShiftsUnconfirmed();
        toast(`Đã nhận diện ${parsedShifts.length} ca thi từ "${file.name}". Vui lòng kiểm tra và Xác nhận!`);
      } else {
        toast('Đã trích xuất văn bản nhưng chưa tách tự động được ca thi — bạn có thể xem/chỉnh văn bản OCR hoặc thêm ca bên dưới.', 'warn');
      }
      logAndSave('Nhận diện lịch thi OCR/PDF', `File ${file.name} (${extracted.engine}) → ${parsedShifts.length} ca`);
      render();
    } catch (err) {
      ocrStatusText = '';
      ocrProgressPct = 0;
      console.error(err);
      render();
      toast(err.message || 'Lỗi khi nhận diện lịch thi.', 'err');
    }
  }

  // ==========================================================================
  // S4: MA TRẬN 18 CA & LỌC GIÁM THỊ THÔNG MINH (3 NHÓM)
  // ==========================================================================
  function renderStep4(main) {
    if (!smartExam.shiftsConfirmed || smartExam.shifts.length === 0) {
      main.innerHTML = `
        <div class="card">
          <div class="alert-box danger">
            ⛔ <strong>Cổng an toàn nghiệp vụ:</strong> Lịch thi ở Bước 3 chưa được người quản lý kiểm tra &amp; xác nhận.
            Hệ thống <strong>không cho phép dùng dữ liệu OCR chưa xác nhận</strong> để lọc lịch trực và phân công giám thị.
          </div>
          <button class="btn btn-primary" id="s4-back-confirm">← Quay lại Bước 3 để kiểm tra &amp; Xác nhận lịch thi</button>
        </div>
      `;
      document.getElementById('s4-back-confirm').onclick = () => {
        smartStep = 3;
        render();
      };
      return;
    }

    const canEdit = canPerform(smartMeta, 'run_filter', smartExam);
    const fc = smartExam.filterConfig;
    const activeTeachers = getSelectedMasterTeachers();
    const excludedAtStep1 = masterDb.teachers.length - activeTeachers.length;
    const matchRes = smartExam.matrixData
      ? matchMatrixToMaster(smartExam.matrixData, activeTeachers, smartExam.manualMatchOverrides, masterDb.teachers)
      : null;
    const leaveMatchRes = smartExam.leaveData
      ? matchMatrixToMaster(smartExam.leaveData, activeTeachers, smartExam.leaveMatchOverrides || {}, masterDb.teachers)
      : null;
    const fRes = smartExam.filterResult;
    const confirmedShifts = smartExam.shifts.filter((s) => s.confirmed);
    if (!activeFilterShiftId || !confirmedShifts.some((s) => s.id === activeFilterShiftId)) {
      activeFilterShiftId = confirmedShifts[0]?.id || null;
    }

    main.innerHTML = `
      <div class="alert-box ${activeTeachers.length === 0 ? 'danger' : 'info'}" style="margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <span>
          👥 Nguồn giáo viên đã tích chọn từ Bước 1 đưa sang Ma trận &amp; Lọc 3 nhóm:
          <strong>${activeTeachers.length} / ${masterDb.teachers.length}</strong> giáo viên
          ${excludedAtStep1 > 0 ? `<span style="color:#475569">(đã loại trừ <strong>${excludedAtStep1}</strong> GV không được chọn)</span>` : '(đang chọn toàn trường)'}.
        </span>
        <button class="btn btn-xs btn-outline" id="s4-back-step1">✏️ Đổi danh sách GV chọn ở Bước 1</button>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Bước 4: Quản lý GT coi thi &amp; Lọc thông minh</h2>
            <p class="card-desc">Đối chiếu danh sách GV gốc với Ma trận ca gác thi. Lọc theo 3 nhóm ưu tiên: <strong>Nhóm 1 (VP+NV) → Nhóm 2 (Biên chế) → Nhóm 3 (Thỉnh giảng có 3–5 tiết)</strong>.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm btn-outline" id="s4-create-mx" ${canEdit ? '' : 'disabled'}>➕ Tạo ma trận mới</button>
            ${
              smartExam.matrixData
                ? `<button class="btn btn-sm btn-outline" id="s4-toggle-mx">${showMatrixEditor ? 'Ẩn bảng sửa ma trận' : '✏️ Xem/Sửa ô ma trận'}</button>
                   <button class="btn btn-sm btn-outline" id="s4-export-mx">⬇ Xuất mẫu Excel</button>`
                : ''
            }
          </div>
        </div>

        <div class="template-bar">
          <strong style="font-size:13px">🗂️ Mẫu ma trận đã lưu (${smartMeta.matrixTemplates.length}):</strong>
          <select id="s4-mx-tpl-sel" style="max-width:260px">
            <option value="">-- Chọn mẫu ma trận --</option>
            ${smartMeta.matrixTemplates.map((t) => `<option value="${t.id}">${esc(t.name)} (${t.rows?.length || 0} GV × ${t.columns?.length || 0} ca)</option>`).join('')}
          </select>
          <button class="btn btn-xs btn-outline" id="s4-mx-apply" ${canEdit ? '' : 'disabled'}>Áp dụng mẫu</button>
          <button class="btn btn-xs btn-success" id="s4-mx-save" ${!canEdit || !smartExam.matrixData ? 'disabled' : ''}>💾 Lưu ma trận thành mẫu</button>
          <button class="btn btn-xs btn-ghost-danger" id="s4-mx-del" ${canEdit ? '' : 'disabled'}>Xoá mẫu</button>
        </div>

        <div class="dropzone" id="s4-dropzone" style="margin-top:10px">
          <div class="dropzone-title">📥 Upload file <code>Phan_Cong_GV_Thinhgiang.xlsx</code> hoặc CSV</div>
          <div class="dropzone-sub">
            ${
              smartExam.matrixData
                ? `Đang nạp: <strong>${esc(smartExam.matrixData.name)}</strong> · ${smartExam.matrixData.rows.length} dòng GV · ${smartExam.matrixData.columns.length} cột ca (${smartExam.matrixData.columns.slice(0, 3).map((c) => c.key).join(', ')}...)`
                : 'Chưa nạp file ma trận 18 ca. Nhóm 1 (VP+NV) và Nhóm 2 (Biên chế) vẫn lọc được; Nhóm 3 (Thỉnh giảng) cần ma trận để kiểm tra 3–5 tiết.'
            }
          </div>
          <input type="file" id="s4-file-inp" accept=".xlsx,.csv,.tsv" hidden />
        </div>

        ${
          matchRes
            ? `
          <div style="margin-top:12px">
            <div class="kpi-grid">
              <div class="kpi-card ok"><div class="kpi-label">Khớp chính xác GV đã chọn</div><div class="kpi-val">${matchRes.stats.matchedCount} / ${matchRes.stats.totalMatrixRows}</div></div>
              ${matchRes.stats.excludedCount ? `<div class="kpi-card"><div class="kpi-label">Bỏ qua (chưa chọn ở B1)</div><div class="kpi-val">${matchRes.stats.excludedCount}</div></div>` : ''}
              <div class="kpi-card ${matchRes.stats.ambiguousCount ? 'warn' : 'ok'}"><div class="kpi-label">Trùng tên cần chọn</div><div class="kpi-val">${matchRes.stats.ambiguousCount}</div></div>
              <div class="kpi-card ${matchRes.stats.unmatchedCount ? 'err' : 'ok'}"><div class="kpi-label">Chưa khớp (Cảnh báo)</div><div class="kpi-val">${matchRes.stats.unmatchedCount}</div></div>
            </div>
            ${renderUnmatchedResolutionHtml(matchRes, canEdit)}
          </div>`
            : ''
        }

        ${showMatrixEditor && smartExam.matrixData ? renderInlineMatrixEditorHtml(smartExam.matrixData, canEdit) : ''}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">🚫 Đối chiếu Danh sách Giáo viên nghỉ coi thi (Không phân công)</h2>
            <p class="card-desc">Upload file mẫu DS GV nghỉ coi thi (dấu <code>x</code> ở ca nghỉ). Hệ thống tự động loại khỏi nguồn lọc của ca tương ứng trước khi xếp phòng.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm btn-outline" id="s4-leave-dl-tpl">⬇ Tải file mẫu GV nghỉ</button>
            ${
              smartExam.leaveData
                ? `<button class="btn btn-sm btn-ghost-danger" id="s4-leave-clear" ${canEdit ? '' : 'disabled'}>✕ Xoá DS nghỉ</button>`
                : ''
            }
          </div>
        </div>

        <div style="margin-bottom:10px">
          <label style="display:inline-flex;align-items:center;gap:8px;font-size:13px;font-weight:600;color:#334155;cursor:pointer">
            <input type="checkbox" id="s4-leave-whole-day" ${smartExam.leaveExcludeWholeDay ? 'checked' : ''} ${canEdit ? '' : 'disabled'} />
            Loại nghỉ <strong>cả ngày</strong> (Sáng + Chiều) nếu GV có đánh dấu <code>x</code> ở bất kỳ buổi nào trong ngày đó
          </label>
        </div>

        <div class="dropzone" id="s4-leave-dropzone">
          <div class="dropzone-title">📥 Upload file Excel <code>Danh_Sach_GV_Nghi_Coi_Thi.xlsx</code> hoặc CSV</div>
          <div class="dropzone-sub">
            ${
              smartExam.leaveData
                ? `Đang nạp: <strong>${esc(smartExam.leaveData.name)}</strong> · ${smartExam.leaveData.rows.length} GV · ${smartExam.leaveData.columns.length} cột ca (${leaveMatchRes?.stats.matchedCount || 0}/${smartExam.leaveData.rows.length} khớp CSDL gốc)`
                : 'Chưa nạp danh sách GV nghỉ coi thi (tuỳ chọn — bỏ qua nếu toàn trường đều sẵn sàng trực).'
            }
          </div>
          <input type="file" id="s4-leave-file" accept=".xlsx,.csv,.tsv" hidden />
        </div>

        ${smartExam.leaveData && leaveMatchRes ? renderLeaveReviewHtml(smartExam.leaveData, leaveMatchRes, canEdit) : ''}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Cấu hình Nhu cầu Giám thị &amp; Chạy Bộ lọc 3 Nhóm</h2>
            <p class="card-desc"><code>Tổng giám thị cần = Số phòng × Số GT/phòng + Số GT dự phòng + Bổ sung</code> · Quy tắc TG: <strong>${fc.minTgPeriods} ≤ số tiết ≤ ${fc.maxTgPeriods}</strong></p>
          </div>
          <button class="btn btn-primary" id="s4-run-filter" ${canEdit && activeTeachers.length > 0 ? '' : 'disabled'}>⚡ Chạy Lọc Giám thị Thông minh (${activeTeachers.length} GV)</button>
        </div>
        <div class="form-grid">
          <div class="field"><label>Số Giám thị / phòng</label><input type="number" min="1" max="4" id="s4-cfg-ppr" value="${fc.proctorsPerRoom}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Số GT dự phòng / ca (0 = lấy đủ theo phòng, không dư)</label><input type="number" min="0" max="20" id="s4-cfg-res" value="${fc.reserveCount}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Số Giám thị bổ sung / ca</label><input type="number" min="0" max="20" id="s4-cfg-ext" value="${fc.extraCount}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Số tiết TG tối thiểu (mặc định 3)</label><input type="number" min="1" max="10" id="s4-cfg-minp" value="${fc.minTgPeriods}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Số tiết TG tối đa (mặc định 5)</label><input type="number" min="1" max="10" id="s4-cfg-maxp" value="${fc.maxTgPeriods}" ${canEdit ? '' : 'disabled'} /></div>
          <div class="field"><label>Quy định riêng kỳ thi</label><input type="text" id="s4-cfg-note" value="${esc(fc.customRuleNote || '')}" ${canEdit ? '' : 'disabled'} /></div>
        </div>
      </div>

      ${fRes ? renderFilterResultsCardHtml(confirmedShifts, fRes) : ''}

      <div class="step-footer">
        <button class="btn btn-outline" id="s4-prev">← Bước 3: Lịch thi OCR</button>
        <button class="btn btn-primary" id="s4-next">Tiếp theo: Bước 5 — Đề xuất Phân công &amp; Chốt →</button>
      </div>
    `;

    const backS1Btn = document.getElementById('s4-back-step1');
    if (backS1Btn) {
      backS1Btn.onclick = () => {
        smartStep = 1;
        render();
      };
    }

    // Matrix upload & templates
    const dz = document.getElementById('s4-dropzone');
    const fi = document.getElementById('s4-file-inp');
    dz.onclick = () => {
      if (!requirePerm('run_filter')) return;
      fi.click();
    };
    dz.ondragover = (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (e.dataTransfer.files[0]) handleMatrixFileUpload(e.dataTransfer.files[0]);
    };
    fi.onchange = () => {
      if (fi.files[0]) handleMatrixFileUpload(fi.files[0]);
      fi.value = '';
    };

    document.getElementById('s4-create-mx').onclick = () => {
      if (!requirePerm('run_filter')) return;
      smartExam.matrixData = createCustomMatrixData(['T2', 'T3', 'T4', 'T5', 'T6', 'T7'], ['Sáng', 'Chiều', 'Tối'], activeTeachers, `Ma trận ${smartExam.examInfo.examName || 'mới'}`);
      smartExam.manualMatchOverrides = {};
      showMatrixEditor = true;
      logAndSave('Tạo ma trận mới', `${smartExam.matrixData.rows.length} dòng GV`);
      render();
    };

    const togBtn = document.getElementById('s4-toggle-mx');
    if (togBtn) {
      togBtn.onclick = () => {
        showMatrixEditor = !showMatrixEditor;
        render();
      };
    }

    const expMxBtn = document.getElementById('s4-export-mx');
    if (expMxBtn) {
      expMxBtn.onclick = async () => {
        const bytes = await exportMatrixTemplateXlsx(smartExam.matrixData);
        downloadBlob(bytes, 'Mau_Ma_Tran_Ca_Gac_Thi.xlsx');
        toast('Đã xuất mẫu Ma trận ca gác thi.');
      };
    }

    document.getElementById('s4-mx-apply').onclick = () => {
      if (!requirePerm('run_filter')) return;
      const tid = document.getElementById('s4-mx-tpl-sel').value;
      const tpl = smartMeta.matrixTemplates.find((t) => t.id === tid);
      if (!tpl) return toast('Chọn mẫu ma trận muốn áp dụng.', 'warn');
      smartExam.matrixData = deepClone(tpl);
      smartExam.manualMatchOverrides = {};
      logAndSave('Áp dụng mẫu ma trận', tpl.name);
      render();
      toast(`Đã nạp mẫu ma trận "${tpl.name}".`);
    };

    document.getElementById('s4-mx-save').onclick = () => {
      if (!requirePerm('edit_templates') || !smartExam.matrixData) return;
      openModal(
        `
        <h3 style="margin-top:0">Lưu Mẫu lịch gác thi</h3>
        <div class="field"><label>Tên mẫu ma trận</label><input id="mx-tpl-name" type="text" value="${esc(smartExam.matrixData.name || 'Mẫu 18 ca')}" /></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
          <button class="btn btn-outline" id="m-cancel">Huỷ</button>
          <button class="btn btn-primary" id="m-save">Lưu mẫu</button>
        </div>
      `,
        (box, close) => {
          box.querySelector('#m-cancel').onclick = close;
          box.querySelector('#m-save').onclick = () => {
            const name = box.querySelector('#mx-tpl-name').value.trim();
            if (!name) return;
            const saved = saveMatrixTemplate(smartMeta, name, smartExam.matrixData);
            logAndSave('Lưu mẫu ma trận', saved.name);
            close();
            render();
            toast(`Đã lưu mẫu ma trận "${saved.name}".`);
          };
        }
      );
    };

    document.getElementById('s4-mx-del').onclick = () => {
      if (!requirePerm('edit_templates')) return;
      const tid = document.getElementById('s4-mx-tpl-sel').value;
      if (!tid) return;
      smartMeta.matrixTemplates = smartMeta.matrixTemplates.filter((t) => t.id !== tid);
      logAndSave('Xoá mẫu ma trận', tid);
      render();
    };

    // Bind manual overrides for unmatched/ambiguous rows
    main.querySelectorAll('.mx-manual-map').forEach((sel) => {
      sel.onchange = () => {
        if (!requirePerm('run_filter')) return;
        const rIdx = sel.dataset.ridx;
        if (sel.value) smartExam.manualMatchOverrides[rIdx] = sel.value;
        else delete smartExam.manualMatchOverrides[rIdx];
        persistAll();
        render();
      };
    });

    // Inline matrix edits
    main.querySelectorAll('.mx-cell-edit').forEach((inp) => {
      inp.onchange = () => {
        const rIdx = Number(inp.dataset.ridx);
        const colKey = inp.dataset.ckey;
        const row = smartExam.matrixData?.rows?.[rIdx];
        if (!row) return;
        const val = Number(inp.value);
        if (Number.isFinite(val) && val > 0) row.periodsByCol[colKey] = val;
        else delete row.periodsByCol[colKey];
        saveSmartExam(smartExam);
        if (bridge.onSmartStateMutated) bridge.onSmartStateMutated();
      };
    });

    // Config fields
    const bindCfg = (id, key, isInt = true) => {
      const el = document.getElementById(id);
      if (el) {
        el.onchange = () => {
          fc[key] = isInt ? Number(el.value) : el.value;
          saveSmartExam(smartExam);
          if (bridge.onSmartStateMutated) bridge.onSmartStateMutated();
        };
      }
    };
    bindCfg('s4-cfg-ppr', 'proctorsPerRoom');
    bindCfg('s4-cfg-res', 'reserveCount');
    bindCfg('s4-cfg-ext', 'extraCount');
    bindCfg('s4-cfg-minp', 'minTgPeriods');
    bindCfg('s4-cfg-maxp', 'maxTgPeriods');
    bindCfg('s4-cfg-note', 'customRuleNote', false);

    // Leave schedule handlers
    const lvWholeDay = document.getElementById('s4-leave-whole-day');
    if (lvWholeDay) {
      lvWholeDay.onchange = () => {
        if (!requirePerm('run_filter')) return;
        smartExam.leaveExcludeWholeDay = Boolean(lvWholeDay.checked);
        syncFilterAndPurgeAssignment();
        persistAll();
        render();
        toast(
          smartExam.leaveExcludeWholeDay
            ? 'Đã bật chế độ nghỉ cả ngày (loại cả Sáng & Chiều nếu có dấu x trong ngày).'
            : 'Đã chuyển về chế độ nghỉ theo đúng buổi (Sáng / Chiều).'
        );
      };
    }

    const lvDz = document.getElementById('s4-leave-dropzone');
    const lvFi = document.getElementById('s4-leave-file');
    lvDz.onclick = () => {
      if (!requirePerm('run_filter')) return;
      lvFi.click();
    };
    lvDz.ondragover = (e) => {
      e.preventDefault();
      lvDz.classList.add('dragover');
    };
    lvDz.ondragleave = () => lvDz.classList.remove('dragover');
    lvDz.ondrop = (e) => {
      e.preventDefault();
      lvDz.classList.remove('dragover');
      if (e.dataTransfer.files[0]) handleLeaveFileUpload(e.dataTransfer.files[0]);
    };
    lvFi.onchange = () => {
      if (lvFi.files[0]) handleLeaveFileUpload(lvFi.files[0]);
      lvFi.value = '';
    };

    document.getElementById('s4-leave-dl-tpl').onclick = async () => {
      const bytes = await exportLeaveTemplateXlsx();
      downloadBlob(bytes, 'Mau_Danh_Sach_GV_Nghi_Coi_Thi.xlsx');
      toast('Đã tải file Excel mẫu Danh sách GV nghỉ coi thi.');
    };

    const lvClear = document.getElementById('s4-leave-clear');
    if (lvClear) {
      lvClear.onclick = () => {
        if (!requirePerm('run_filter')) return;
        smartExam.leaveData = null;
        smartExam.leaveMatchOverrides = {};
        syncFilterAndPurgeAssignment();
        logAndSave('Xoá DS giáo viên nghỉ coi thi', smartExam.examInfo.examName);
        render();
        toast('Đã xoá danh sách GV nghỉ coi thi.');
      };
    }

    main.querySelectorAll('.lv-manual-map').forEach((sel) => {
      sel.onchange = () => {
        if (!requirePerm('run_filter')) return;
        if (!smartExam.leaveMatchOverrides) smartExam.leaveMatchOverrides = {};
        if (sel.value) smartExam.leaveMatchOverrides[sel.dataset.ridx] = sel.value;
        else delete smartExam.leaveMatchOverrides[sel.dataset.ridx];
        syncFilterAndPurgeAssignment();
        persistAll();
        render();
      };
    });

    main.querySelectorAll('.lv-cell-toggle').forEach((chk) => {
      chk.onchange = () => {
        if (!requirePerm('run_filter')) return;
        const r = smartExam.leaveData?.rows?.[Number(chk.dataset.ridx)];
        if (!r) return;
        if (chk.checked) r.leaveByCol[chk.dataset.ckey] = true;
        else delete r.leaveByCol[chk.dataset.ckey];
        syncFilterAndPurgeAssignment();
        persistAll();
        render();
      };
    });

    document.getElementById('s4-run-filter').onclick = () => {
      if (!requirePerm('run_filter')) return;
      const effCfg = getEffectiveFilterConfig();
      const mRes = smartExam.matrixData
        ? matchMatrixToMaster(smartExam.matrixData, activeTeachers, smartExam.manualMatchOverrides, masterDb.teachers)
        : null;
      const lvRes = smartExam.leaveData
        ? matchMatrixToMaster(smartExam.leaveData, activeTeachers, smartExam.leaveMatchOverrides || {}, masterDb.teachers)
        : null;
      smartExam.filterResult = runSmartFilter(
        smartExam.shifts,
        activeTeachers,
        smartExam.matrixData,
        mRes,
        effCfg,
        smartExam.leaveData,
        lvRes
      );
      syncFilterAndPurgeAssignment();
      logAndSave('Chạy Lọc Giám thị Thông minh', `${smartExam.filterResult.shiftCount} ca · ${activeTeachers.length} GV chọn · thiếu ${smartExam.filterResult.totalShortage}`);
      render();
      if (smartExam.filterResult.totalShortage > 0) {
        toast('Đã lọc xong — có ca bị thiếu giám thị, xem đề xuất bổ sung (không tự đưa GV ngoài ĐK).', 'warn');
      } else {
        toast('Đã lọc Giám thị đủ điều kiện cho tất cả ca thi!', 'ok');
      }
    };

    main.querySelectorAll('.s4-shift-tab').forEach((b) => {
      b.onclick = () => {
        activeFilterShiftId = b.dataset.sid;
        render();
      };
    });
    main.querySelectorAll('.s4-grp-tab').forEach((b) => {
      b.onclick = () => {
        activeFilterGroupTab = b.dataset.gtab;
        render();
      };
    });

    document.getElementById('s4-prev').onclick = () => {
      smartStep = 3;
      render();
    };
    document.getElementById('s4-next').onclick = () => {
      smartStep = 5;
      render();
    };
  }

  async function handleMatrixFileUpload(file) {
    if (!requirePerm('run_filter')) return;
    try {
      const buf = await file.arrayBuffer();
      const mx = await importShiftMatrixXlsx(buf, file.name);
      smartExam.matrixData = mx;
      smartExam.manualMatchOverrides = {};
      const activeTeachers = getSelectedMasterTeachers();
      const mRes = matchMatrixToMaster(mx, activeTeachers, {}, masterDb.teachers);
      logAndSave(
        'Nhập Ma trận ca gác thi',
        `File ${file.name}: ${mx.rows.length} dòng × ${mx.columns.length} ca · Khớp ${mRes.stats.matchedCount}/${mx.rows.length}, Bỏ qua chưa chọn ${mRes.stats.excludedCount}, Chưa khớp ${mRes.stats.unmatchedCount}`
      );
      render();
      if (mRes.stats.unmatchedCount > 0 || mRes.stats.ambiguousCount > 0) {
        toast(
          `Đã nạp ma trận (${mx.rows.length} dòng). Có ${mRes.stats.unmatchedCount} chưa khớp & ${mRes.stats.ambiguousCount} trùng tên cần kiểm tra!`,
          'warn'
        );
      } else {
        toast(
          `Đã nạp ma trận "${file.name}" — đối chiếu khớp ${mRes.stats.matchedCount} GV đã chọn${mRes.stats.excludedCount ? ` (bỏ qua ${mRes.stats.excludedCount} GV chưa chọn ở Bước 1)` : ''}!`,
          'ok'
        );
      }
    } catch (err) {
      console.error(err);
      toast(err.message || 'Lỗi khi đọc file Ma trận ca gác thi.', 'err');
    }
  }

  async function handleLeaveFileUpload(file) {
    if (!requirePerm('run_filter')) return;
    try {
      const buf = await file.arrayBuffer();
      const lv = await importLeaveScheduleXlsx(buf, file.name);
      smartExam.leaveData = lv;
      smartExam.leaveMatchOverrides = {};
      const activeTeachers = getSelectedMasterTeachers();
      const mRes = matchMatrixToMaster(lv, activeTeachers, {}, masterDb.teachers);
      syncFilterAndPurgeAssignment();
      logAndSave(
        'Nhập DS GV nghỉ coi thi',
        `File ${file.name}: ${lv.rows.length} GV × ${lv.columns.length} ca · Khớp ${mRes.stats.matchedCount}/${lv.rows.length}`
      );
      render();
      if (mRes.stats.unmatchedCount > 0 || mRes.stats.ambiguousCount > 0) {
        toast(`Đã nạp DS nghỉ (${lv.rows.length} GV). Có ${mRes.stats.unmatchedCount + mRes.stats.ambiguousCount} dòng cần kiểm tra khớp tên.`, 'warn');
      } else {
        toast(`Đã nạp & áp dụng DS nghỉ (${mRes.stats.matchedCount}/${lv.rows.length} GV khớp)!`, 'ok');
      }
    } catch (err) {
      console.error(err);
      toast(err.message || 'Lỗi khi đọc file Danh sách GV nghỉ coi thi.', 'err');
    }
  }

  function renderLeaveReviewHtml(leaveData, leaveMatchRes, canEdit) {
    const unresolved = [
      ...leaveMatchRes.ambiguous.map((a) => ({ row: a.matrixRow, msg: a.reason, options: a.candidates })),
      ...leaveMatchRes.unmatched.map((u) => ({ row: u.matrixRow, msg: u.reason, options: masterDb.teachers })),
    ];
    return `
      <div style="margin-top:10px">
        ${
          unresolved.length === 0
            ? `<div class="alert-box ok">✅ Đã đối chiếu khớp <strong>${leaveMatchRes.stats.matchedCount}/${leaveMatchRes.stats.totalMatrixRows}</strong> giáo viên nghỉ với CSDL gốc!</div>`
            : `<div class="alert-box warn">⚠️ Có <strong>${unresolved.length}</strong> GV trong DS nghỉ chưa khớp — vui lòng chọn thủ công:
                <div class="table-wrap" style="margin-top:6px;max-height:160px">
                  <table class="data-table">
                    <thead><tr><th>Tên trong DS nghỉ</th><th>Môn</th><th>Chọn khớp GV gốc</th></tr></thead>
                    <tbody>
                      ${unresolved
                        .map(
                          (it) => `<tr>
                            <td><strong>${esc(it.row.fullName)}</strong></td>
                            <td>${esc(it.row.subject)}</td>
                            <td>
                              <select class="lv-manual-map" data-ridx="${it.row.rowIdx}" ${canEdit ? '' : 'disabled'}>
                                <option value="">-- Không khớp / Bỏ qua --</option>
                                ${it.options.map((t) => `<option value="${t.id}" ${(smartExam.leaveMatchOverrides || {})[it.row.rowIdx] === t.id ? 'selected' : ''}>${esc(t.code)} - ${esc(formatFullName(t.ho, t.ten))} (${esc(t.subject)})</option>`).join('')}
                              </select>
                            </td>
                          </tr>`
                        )
                        .join('')}
                    </tbody>
                  </table>
                </div>
              </div>`
        }
        <details style="margin-top:8px" open>
          <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:#475569">📋 Xem / Chỉnh dấu nghỉ ("x") theo từng ca (${leaveData.rows.length} GV)</summary>
          <div class="table-wrap" style="margin-top:6px;max-height:240px">
            <table class="data-table">
              <thead>
                <tr>
                  <th>STT</th><th>Họ và tên</th><th>Môn</th>
                  ${leaveData.columns.map((c) => `<th class="c" style="font-size:11px;min-width:68px">${esc(c.weekday)}<br/>${c.date ? `${esc(c.date)}<br/>` : ''}<strong>${esc(c.periodOfDay)}</strong></th>`).join('')}
                </tr>
              </thead>
              <tbody>
                ${leaveData.rows
                  .map(
                    (r, i) => `<tr>
                      <td class="c">${i + 1}</td>
                      <td><strong>${esc(r.fullName)}</strong></td>
                      <td class="c">${esc(r.subject)}</td>
                      ${leaveData.columns
                        .map(
                          (c) => `<td class="c">
                            <input type="checkbox" class="lv-cell-toggle" data-ridx="${r.rowIdx}" data-ckey="${esc(c.colKey)}" ${r.leaveByCol?.[c.colKey] ? 'checked' : ''} ${canEdit ? '' : 'disabled'} />
                          </td>`
                        )
                        .join('')}
                    </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </details>
      </div>
    `;
  }

  function renderUnmatchedResolutionHtml(matchRes, canEdit) {
    if (matchRes.ambiguous.length === 0 && matchRes.unmatched.length === 0) {
      return `<div class="alert-box ok" style="margin-top:8px">✅ Đã đối chiếu chính xác <strong>100%</strong> (${matchRes.stats.matchedCount}/${matchRes.stats.totalMatrixRows}) giáo viên trong Ma trận với Danh sách giáo viên gốc!</div>`;
    }
    const items = [
      ...matchRes.ambiguous.map((a) => ({ row: a.matrixRow, msg: a.reason, options: a.candidates })),
      ...matchRes.unmatched.map((u) => ({ row: u.matrixRow, msg: u.reason, options: masterDb.teachers })),
    ];
    return `
      <div class="alert-box warn" style="margin-top:8px">
        ⚠️ Có <strong>${items.length}</strong> dòng trong Ma trận chưa tự động khớp được (hệ thống <strong>không tự đoán</strong> — vui lòng chọn thủ công nếu cần):
        <div class="table-wrap" style="margin-top:8px;max-height:200px">
          <table class="data-table">
            <thead><tr><th>Tên trong Ma trận</th><th>Môn</th><th>Lý do</th><th>Chọn khớp với GV gốc</th></tr></thead>
            <tbody>
              ${items
                .map(
                  (it) => `<tr>
                    <td><strong>${esc(it.row.fullName)}</strong></td>
                    <td>${esc(it.row.subject)}</td>
                    <td style="font-size:12px">${esc(it.msg)}</td>
                    <td>
                      <select class="mx-manual-map" data-ridx="${it.row.rowIdx}" ${canEdit ? '' : 'disabled'}>
                        <option value="">-- Không khớp / Bỏ qua --</option>
                        ${it.options.map((t) => `<option value="${t.id}" ${smartExam.manualMatchOverrides[it.row.rowIdx] === t.id ? 'selected' : ''}>${esc(t.code)} - ${esc(formatFullName(t.ho, t.ten))} (${esc(t.subject)} · ${esc(t.category)})</option>`).join('')}
                      </select>
                    </td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderInlineMatrixEditorHtml(mx, canEdit) {
    return `
      <div class="table-wrap" style="margin-top:12px;max-height:320px">
        <table class="data-table">
          <thead>
            <tr>
              <th>STT</th><th>Họ và tên GV</th><th>Môn</th><th>Phân loại</th>
              ${mx.columns.map((c) => `<th class="c">${esc(c.label || c.key)}</th>`).join('')}
            </tr>
          </thead>
          <tbody>
            ${mx.rows
              .map(
                (r) => `<tr>
                  <td class="c">${r.stt}</td>
                  <td><strong>${esc(r.fullName)}</strong></td>
                  <td>${esc(r.subject)}</td>
                  <td class="c">${esc(r.category)}</td>
                  ${mx.columns
                    .map(
                      (c) => `<td class="c" style="padding:2px">
                        <input type="number" min="0" max="10" class="mx-cell-edit" data-ridx="${r.rowIdx}" data-ckey="${esc(c.key)}" value="${r.periodsByCol?.[c.key] || ''}" style="width:48px;text-align:center;padding:3px" ${canEdit ? '' : 'disabled'} />
                      </td>`
                    )
                    .join('')}
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderFilterResultsCardHtml(confirmedShifts, fRes) {
    const sess = confirmedShifts.find((s) => s.id === activeFilterShiftId) || confirmedShifts[0];
    if (!sess) return '';
    const fs = fRes.perShift[sess.id];
    if (!fs) return '';

    let rowsList = [];
    if (activeFilterGroupTab === 'g1') rowsList = fs.group1;
    else if (activeFilterGroupTab === 'g2') rowsList = fs.group2;
    else if (activeFilterGroupTab === 'g3') rowsList = fs.group3;
    else if (activeFilterGroupTab === 'ineligible') rowsList = fs.ineligible;
    else rowsList = fs.eligibleAll;

    return `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Kết quả Lọc Giám thị theo từng Ca thi</h2>
            <p class="card-desc">Chọn từng ca bên dưới để xem số lượng đủ ĐK, đối chiếu nhu cầu và danh sách loại trừ minh bạch.</p>
          </div>
        </div>

        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">
          ${confirmedShifts
            .map((s) => {
              const sf = fRes.perShift[s.id];
              const warnMark = sf && sf.shortage > 0 ? ' ⚠️' : ' ✓';
              return `<button class="btn btn-sm ${s.id === sess.id ? 'btn-primary' : 'btn-outline'} s4-shift-tab" data-sid="${s.id}">
                ${esc(s.weekday)} ${esc(s.periodOfDay)} · ${esc(s.subject)} (${sf?.eligibleForRooms.length || 0}/${sf?.totalRequired || 0})${warnMark}
              </button>`;
            })
            .join('')}
        </div>

        <div class="kpi-grid">
          <div class="kpi-card"><div class="kpi-label">Cột Ma trận ánh xạ</div><div class="kpi-val">${esc(fs.shiftKey)}</div><div class="kpi-sub">${fs.hasMatrixCol ? 'Có dữ liệu ma trận' : 'Chưa có cột trong ma trận'}</div></div>
          <div class="kpi-card"><div class="kpi-label">Tổng GT cần (${fs.roomCount} phòng)</div><div class="kpi-val">${fs.totalRequired}</div><div class="kpi-sub">${fs.requiredForRooms} phòng + ${fs.reserveCount} DP + ${fs.extraCount} BS</div></div>
          <div class="kpi-card ${fs.shortage > 0 ? 'err' : 'ok'}"><div class="kpi-label">Đủ ĐK coi phòng</div><div class="kpi-val">${fs.eligibleForRooms.length}</div><div class="kpi-sub">${fs.shortage > 0 ? `THIẾU ${fs.shortage} GT!` : `Dư ${fs.surplus} GT`}</div></div>
          <div class="kpi-card"><div class="kpi-label">Nhóm 1 (VP+NV)</div><div class="kpi-val">${fs.group1.length}</div></div>
          <div class="kpi-card"><div class="kpi-label">Nhóm 2 (Biên chế)</div><div class="kpi-val">${fs.group2.length}</div></div>
          <div class="kpi-card"><div class="kpi-label">Nhóm 3 (TG 3–5 tiết)</div><div class="kpi-val">${fs.group3.length}</div><div class="kpi-sub">Loại: ${fs.ineligible.length} (Nghỉ: ${fs.onLeaveCount || 0})</div></div>
        </div>

        ${
          fs.shortage > 0
            ? `<div class="alert-box danger">
                ⚠️ Ca <strong>${esc(sess.weekday)} ${esc(sess.periodOfDay)} - ${esc(sess.subject)}</strong> thiếu <strong>${fs.shortage}</strong> giám thị so với nhu cầu (${fs.eligibleForRooms.length}/${fs.totalRequired}). Hệ thống <strong>không tự ý đưa GV ngoài điều kiện vào</strong>.<br/>
                <strong>Đề xuất:</strong> ${fs.suggestions.map(esc).join(' · ')}
              </div>`
            : ''
        }

        <div style="display:flex;gap:6px;flex-wrap:wrap;margin:10px 0">
          <button class="btn btn-xs ${activeFilterGroupTab === 'eligible' ? 'btn-primary' : 'btn-outline'} s4-grp-tab" data-gtab="eligible">Tất cả đủ ĐK (${fs.eligibleAll.length})</button>
          <button class="btn btn-xs ${activeFilterGroupTab === 'g1' ? 'btn-primary' : 'btn-outline'} s4-grp-tab" data-gtab="g1">Nhóm 1: VP + NV (${fs.group1.length})</button>
          <button class="btn btn-xs ${activeFilterGroupTab === 'g2' ? 'btn-primary' : 'btn-outline'} s4-grp-tab" data-gtab="g2">Nhóm 2: Biên chế (${fs.group2.length})</button>
          <button class="btn btn-xs ${activeFilterGroupTab === 'g3' ? 'btn-primary' : 'btn-outline'} s4-grp-tab" data-gtab="g3">Nhóm 3: TG 3–5 tiết (${fs.group3.length})</button>
          <button class="btn btn-xs ${activeFilterGroupTab === 'ineligible' ? 'btn-danger-solid' : 'btn-outline'} s4-grp-tab" data-gtab="ineligible">Không đủ ĐK (${fs.ineligible.length})</button>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>STT</th><th>Mã GV</th><th>Họ và tên</th><th>Môn dạy</th><th>Vai trò / Phân loại</th><th>Nhóm ưu tiên</th><th>Số tiết ca này</th><th>Lý do / Ghi chú lọc</th></tr>
            </thead>
            <tbody>
              ${
                rowsList.length === 0
                  ? `<tr><td colspan="8" class="c" style="padding:18px;color:#64748b">Không có giáo viên nào trong danh sách này.</td></tr>`
                  : rowsList
                      .map(
                        (e, i) => `
                  <tr>
                    <td class="c">${i + 1}</td>
                    <td class="c"><span class="badge badge-gray">${esc(e.code || e.teacher.code)}</span></td>
                    <td><strong>${esc(formatFullName(e.teacher.ho, e.teacher.ten))}</strong>${e.teacher.healthLimited ? ' <span class="badge badge-danger">❤️ Yếu</span>' : ''}</td>
                    <td class="c">${esc(e.teacher.subject)}</td>
                    <td class="c">${esc(e.teacher.role)} · ${esc(e.teacher.category)}</td>
                    <td class="c"><span class="badge ${e.tier === 1 ? 'badge-warn' : e.tier === 2 ? 'badge-green' : 'badge-blue'}">${esc(e.tierLabel || 'Nhóm 3 (TG)')}</span></td>
                    <td class="c">${e.periods === null || e.periods === undefined ? '—' : `<strong>${e.periods}</strong>`}</td>
                    <td style="font-size:12.5px">${esc(e.reason)}</td>
                  </tr>
                `
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // ==========================================================================
  // S5: ĐỀ XUẤT PHÂN CÔNG, ĐIỀU CHỈNH, SO SÁNH PHƯƠNG ÁN & CHỐT KHOÁ
  // ==========================================================================
  function renderStep5(main) {
    if (!smartExam.shiftsConfirmed || !smartExam.filterResult) {
      main.innerHTML = `
        <div class="card">
          <div class="alert-box warn">⚠️ Vui lòng hoàn thành Bước 3 (Xác nhận Lịch thi) và Bước 4 (Chạy Lọc Giám thị Thông minh) trước khi phân công vào phòng thi.</div>
          <button class="btn btn-primary" id="s5-go-4">← Sang Bước 4 để chạy bộ lọc</button>
        </div>
      `;
      document.getElementById('s5-go-4').onclick = () => {
        smartStep = 4;
        render();
      };
      return;
    }

    const locked = Boolean(smartExam.finalized?.locked);
    const canEdit = canPerform(smartMeta, 'edit_assignment', smartExam);
    const canUnlock = canPerform(smartMeta, 'unlock_exam', smartExam);
    const canFinalize = canPerform(smartMeta, 'finalize_exam', smartExam);
    const confirmedShifts = smartExam.shifts.filter((s) => s.confirmed);
    if (!activeAssignShiftId || !confirmedShifts.some((s) => s.id === activeAssignShiftId)) {
      activeAssignShiftId = confirmedShifts[0]?.id || null;
    }

    const activeTeachers = getSelectedMasterTeachers();
    const effCfg = getEffectiveFilterConfig();
    const lvRes = smartExam.leaveData
      ? matchMatrixToMaster(smartExam.leaveData, activeTeachers, smartExam.leaveMatchOverrides || {}, masterDb.teachers)
      : null;

    const audit = smartExam.assignment
      ? auditSmartAssignment(smartExam.shifts, smartExam.assignment, smartExam.filterResult, activeTeachers, effCfg, smartExam.leaveData, lvRes)
      : null;

    main.innerHTML = `
      ${
        locked
          ? `<div class="alert-box danger">
              🔒 <strong>BẢNG PHÂN CÔNG ĐÃ ĐƯỢC CHỐT CHÍNH THỨC</strong> (lúc ${esc(formatDateTimeVi(smartExam.finalized.lockedAt))} bởi ${esc(smartExam.finalized.lockedBy)}).
              Dữ liệu đang ở chế độ chỉ đọc. ${canUnlock ? '<button class="btn btn-xs btn-outline" id="s5-unlock-top" style="margin-left:10px">🔓 Mở khoá (Admin)</button>' : 'Chỉ <strong>Quản trị viên (Admin)</strong> mới được phép mở khoá.'}
            </div>`
          : ''
      }

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Bước 5: Đề xuất Phân công, Kiểm tra Xung đột &amp; Chốt chính thức</h2>
            <p class="card-desc">Đề xuất tự động ghép cặp theo cấu trúc <strong>GT1: Biên chế / Nhân viên</strong> (ưu tiên xếp hết GT1, nếu dư mới đẩy sang GT2) → tiếp theo <strong>GT2: Thỉnh giảng</strong>; ưu tiên sức khoẻ yếu đúng phòng &amp; tránh lặp phòng/cặp.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm btn-primary" id="s5-propose" ${canEdit ? '' : 'disabled'}>⚡ Đề xuất tự động</button>
            <button class="btn btn-sm btn-outline" id="s5-save-draft" ${canEdit && smartExam.assignment ? '' : 'disabled'}>💾 Lưu nháp</button>
            <button class="btn btn-sm btn-outline" id="s5-save-plan" ${canEdit && smartExam.assignment ? '' : 'disabled'}>📑 Lưu thành Phương án</button>
            <button class="btn btn-sm btn-success" id="s5-finalize" ${canFinalize && smartExam.assignment ? '' : 'disabled'}>🔒 Chốt phân công chính thức</button>
            <button class="btn btn-sm btn-outline" id="s5-go-export" ${smartExam.assignment ? '' : 'disabled'}>📄 Xuất 5 File QĐ (Bước 6) →</button>
          </div>
        </div>

        <div class="template-bar">
          <strong style="font-size:13px">🗂️ Phương án đã lưu (${smartExam.plans.length}):</strong>
          <select id="s5-plan-sel" style="max-width:260px">
            <option value="">-- Chọn phương án --</option>
            ${smartExam.plans.map((p) => `<option value="${p.id}">${esc(p.name)} (${esc(formatDateTimeVi(p.savedAt))})</option>`).join('')}
          </select>
          <button class="btn btn-xs btn-outline" id="s5-plan-restore" ${canEdit ? '' : 'disabled'}>↩ Khôi phục phương án</button>
          <button class="btn btn-xs btn-outline" id="s5-plan-compare" ${smartExam.plans.length >= 2 || (smartExam.plans.length >= 1 && smartExam.assignment) ? '' : 'disabled'}>⚖️ So sánh 2 phương án</button>
        </div>

        ${audit ? renderAssignmentWarningsHtml(audit) : ''}
      </div>

      ${
        !smartExam.assignment
          ? `<div class="card" style="text-align:center;padding:34px;color:#475569">Chưa có bảng đề xuất phân công. Nhấn <strong>⚡ Đề xuất tự động</strong> để hệ thống sắp xếp từ danh sách đủ điều kiện.</div>`
          : renderAssignmentShiftTableHtml(confirmedShifts, activeAssignShiftId, canEdit)
      }

      <div class="step-footer">
        <button class="btn btn-outline" id="s5-prev">← Bước 4: Ma trận &amp; Lọc</button>
        <button class="btn btn-primary" id="s5-next">Tiếp theo: Bước 6 — Dashboard &amp; Xuất Báo cáo →</button>
      </div>
    `;

    const unlockTop = document.getElementById('s5-unlock-top');
    if (unlockTop) {
      unlockTop.onclick = () => openUnlockExamModal();
    }

    document.getElementById('s5-propose').onclick = () => {
      if (!requirePerm('edit_assignment')) return;
      // Always refresh filterResult with latest Step 1 selection & Step 4 leave data before proposing
      const mResNow = smartExam.matrixData
        ? matchMatrixToMaster(smartExam.matrixData, activeTeachers, smartExam.manualMatchOverrides || {}, masterDb.teachers)
        : null;
      const lvResNow = smartExam.leaveData
        ? matchMatrixToMaster(smartExam.leaveData, activeTeachers, smartExam.leaveMatchOverrides || {}, masterDb.teachers)
        : null;
      smartExam.filterResult = runSmartFilter(
        smartExam.shifts,
        activeTeachers,
        smartExam.matrixData,
        mResNow,
        effCfg,
        smartExam.leaveData,
        lvResNow
      );
      smartExam.assignment = proposeSmartAssignment(
        smartExam.shifts,
        smartExam.filterResult,
        activeTeachers,
        effCfg,
        Date.now() & 0xffff,
        smartExam.leaveData,
        lvResNow
      );
      logAndSave('Đề xuất phân công tự động', `${confirmedShifts.length} ca thi · ${activeTeachers.length} GV chọn`);
      render();
      toast('Đã tạo đề xuất phân công từ danh sách giám thị được chọn & đủ điều kiện.');
    };

    document.getElementById('s5-save-draft').onclick = () => {
      if (!requirePerm('edit_assignment')) return;
      logAndSave('Lưu bản nháp phân công', smartExam.examInfo.examName);
      toast('Đã lưu bản nháp phân công.');
    };

    document.getElementById('s5-save-plan').onclick = () => {
      if (!requirePerm('edit_assignment')) return;
      openModal(
        `
        <h3 style="margin-top:0">Lưu Phương án phân công</h3>
        <div class="field"><label>Tên phương án</label><input id="plan-name-inp" type="text" value="Phương án ${String.fromCharCode(65 + smartExam.plans.length)}" /></div>
        <div class="field" style="margin-top:8px"><label>Ghi chú</label><input id="plan-note-inp" type="text" placeholder="VD: Ưu tiên cân bằng T7" /></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
          <button class="btn btn-outline" id="m-cancel">Huỷ</button>
          <button class="btn btn-primary" id="m-save">Lưu phương án</button>
        </div>
      `,
        (box, close) => {
          box.querySelector('#m-cancel').onclick = close;
          box.querySelector('#m-save').onclick = () => {
            const name = box.querySelector('#plan-name-inp').value.trim() || `Phương án ${smartExam.plans.length + 1}`;
            const note = box.querySelector('#plan-note-inp').value.trim();
            const curAudit = auditSmartAssignment(smartExam.shifts, smartExam.assignment, smartExam.filterResult, activeTeachers, effCfg, smartExam.leaveData, lvRes);
            smartExam.plans.push({
              id: nextId('plan'),
              name,
              note,
              savedAt: new Date().toISOString(),
              savedBy: smartMeta.auth?.userName || 'Quản trị viên',
              assignment: deepClone(smartExam.assignment),
              summary: { ...curAudit.kpis, warnings: curAudit.totalWarningCount },
            });
            logAndSave('Lưu phương án phân công', name);
            close();
            render();
            toast(`Đã lưu "${name}".`);
          };
        }
      );
    };

    document.getElementById('s5-plan-restore').onclick = () => {
      if (!requirePerm('edit_assignment')) return;
      const pid = document.getElementById('s5-plan-sel').value;
      const p = smartExam.plans.find((x) => x.id === pid);
      if (!p) return toast('Chọn phương án cần khôi phục.', 'warn');
      smartExam.assignment = deepClone(p.assignment);
      logAndSave('Khôi phục phương án', p.name);
      render();
      toast(`Đã khôi phục "${p.name}".`);
    };

    document.getElementById('s5-plan-compare').onclick = () => openComparePlansModal();

    document.getElementById('s5-finalize').onclick = () => {
      if (!requirePerm('finalize_exam')) return;
      smartExam.finalized = {
        locked: true,
        lockedAt: new Date().toISOString(),
        lockedBy: smartMeta.auth?.userName || ROLES[smartMeta.auth?.role || 'admin']?.label || 'Quản trị viên',
        historyId: null,
      };
      const hist = archiveExamToHistory(smartMeta, smartExam, masterDb, 'Chốt phân công chính thức');
      if (hist) smartExam.finalized.historyId = hist.id;
      logAndSave('Chốt phân công chính thức', `${smartExam.examInfo.examName} → Hồ sơ ${hist?.id || ''}`);
      render();
      toast('Đã CHỐT & KHOÁ phân công chính thức và lưu vào Hồ sơ Lịch sử kỳ thi!');
    };

    document.getElementById('s5-go-export').onclick = () => {
      step6SubTab = 'official5';
      smartStep = 6;
      render();
    };

    // Shift assignment row event bindings
    main.querySelectorAll('.s5-shift-tab').forEach((b) => {
      b.onclick = () => {
        activeAssignShiftId = b.dataset.sid;
        swapPending = null;
        render();
      };
    });

    main.querySelectorAll('.s5-swap-btn').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('edit_assignment')) return;
        const { sid, rm, sidx, isres, label } = btn.dataset;
        const cur = { sid, rm, sidx: Number(sidx), isres: isres === '1', label };
        if (!swapPending || swapPending.sid !== sid) {
          swapPending = cur;
          render();
          toast(`Đã chọn "${label}". Bấm nút ⇄ Đổi chéo ở vị trí thứ 2 trong cùng ca để hoán đổi.`, 'info');
          return;
        }
        if (swapPending.rm === cur.rm && swapPending.sidx === cur.sidx && swapPending.isres === cur.isres) {
          swapPending = null;
          render();
          return;
        }
        const sa = smartExam.assignment?.shifts?.[sid];
        if (!sa) return;
        const readSlot = (slot) => (slot.isres ? sa.reserves?.[slot.sidx] || null : sa.rooms?.[slot.rm]?.[slot.sidx] || null);
        const writeSlot = (slot, val) => {
          if (slot.isres) sa.reserves[slot.sidx] = val;
          else {
            if (!sa.rooms[slot.rm]) sa.rooms[slot.rm] = [];
            sa.rooms[slot.rm][slot.sidx] = val;
          }
        };
        const aId = readSlot(swapPending);
        const bId = readSlot(cur);
        writeSlot(swapPending, bId);
        writeSlot(cur, aId);
        const prevLabel = swapPending.label;
        swapPending = null;
        recordAdjustment(sid, `Đổi chéo vị trí: ${prevLabel} ⇄ ${cur.label}`);
        render();
        toast(`Đã đổi chéo ${prevLabel} ⇄ ${cur.label}!`);
      };
    });

    main.querySelectorAll('.s5-add-slot-btn').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('edit_assignment')) return;
        const sess = confirmedShifts.find((s) => s.id === btn.dataset.sid);
        if (sess) openSmartAddOrReplaceModal(sess, null, null, false);
      };
    });

    main.querySelectorAll('.s5-change-btn').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('edit_assignment')) return;
        const { sid, rm, sidx, isres } = btn.dataset;
        const sess = confirmedShifts.find((s) => s.id === sid);
        if (sess) openSmartAddOrReplaceModal(sess, rm, Number(sidx), isres === '1');
      };
    });

    main.querySelectorAll('.s5-move-btn').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('edit_assignment')) return;
        const { sid, rm, sidx, isres, tid } = btn.dataset;
        openMoveTeacherModal(sid, rm, Number(sidx), isres === '1', tid);
      };
    });

    main.querySelectorAll('.s5-remove-btn').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('edit_assignment')) return;
        const { sid, rm, sidx, isres, tid } = btn.dataset;
        const sa = smartExam.assignment?.shifts?.[sid];
        if (!sa) return;
        if (isres === '1') {
          sa.reserves.splice(Number(sidx), 1);
        } else if (sa.rooms?.[rm]) {
          sa.rooms[rm][Number(sidx)] = null;
        }
        recordAdjustment(sid, `Xoá giám thị (${rm})`, tid);
        render();
      };
    });

    main.querySelectorAll('.s5-note-inp').forEach((inp) => {
      inp.onchange = () => {
        if (!requirePerm('edit_assignment')) return;
        const { sid, nkey } = inp.dataset;
        const sa = smartExam.assignment?.shifts?.[sid];
        if (!sa) return;
        if (!sa.notes) sa.notes = {};
        sa.notes[nkey] = inp.value.trim();
        recordAdjustment(sid, `Cập nhật lý do điều chỉnh (${nkey}): ${inp.value.trim()}`);
      };
    });

    document.getElementById('s5-prev').onclick = () => {
      smartStep = 4;
      render();
    };
    document.getElementById('s5-next').onclick = () => {
      smartStep = 6;
      render();
    };
  }

  function recordAdjustment(shiftId, detail, teacherId = null) {
    const t = teacherId ? masterDb.teachers.find((x) => x.id === teacherId) : null;
    const msg = t ? `${detail} — ${formatFullName(t.ho, t.ten)}` : detail;
    smartExam.adjustments.unshift({
      id: nextId('adj'),
      at: new Date().toISOString(),
      user: smartMeta.auth?.userName || 'Quản trị viên',
      role: smartMeta.auth?.role || 'admin',
      shiftId,
      detail: msg,
    });
    logAndSave('Điều chỉnh phân công', msg);
  }

  function renderAssignmentWarningsHtml(audit) {
    const w = audit.warnings;
    const blocks = [];
    if (w.duplicateInShift.length) {
      blocks.push(`• <strong>Trùng ca (${w.duplicateInShift.length}):</strong> ${w.duplicateInShift.map((d) => `${esc(d.teacherName)} [${d.places.join(' & ')}]`).join('; ')}`);
    }
    if (w.twoRoomsSameShift.length) {
      blocks.push(`• <strong>Xếp vào 2 phòng cùng ca (${w.twoRoomsSameShift.length}):</strong> ${w.twoRoomsSameShift.map((d) => `${esc(d.teacherName)} (${d.rooms.join(', ')})`).join('; ')}`);
    }
    if (w.notInMaster.length) {
      blocks.push(`• <strong>Không có trong DS gốc (${w.notInMaster.length}):</strong> ${w.notInMaster.map((d) => `${esc(d.teacherId)} (${esc(d.place)})`).join('; ')}`);
    }
    if (w.ineligibleAssigned.length) {
      blocks.push(`• <strong>GV không đủ điều kiện lọc (${w.ineligibleAssigned.length}):</strong> ${w.ineligibleAssigned.map((d) => `${esc(d.teacherName)} (${esc(d.place)}: ${esc(d.reason)})`).join('; ')}`);
    }
    if (w.weakHealthViolations.length) {
      blocks.push(`• <strong>GV sức khoẻ yếu sai phòng ưu tiên (${w.weakHealthViolations.length}):</strong> ${w.weakHealthViolations.map((d) => `${esc(d.teacherName)} ở ${esc(d.roomName)} [ưu tiên: ${esc(d.preferredRooms)}]`).join('; ')}`);
    }
    if (w.understaffedRooms.length) {
      blocks.push(`• <strong>Phòng chưa đủ GT (${w.understaffedRooms.length}):</strong> ${w.understaffedRooms.slice(0, 6).map((d) => `${esc(d.roomName)} (${d.assigned}/${d.required})`).join(', ')}${w.understaffedRooms.length > 6 ? '...' : ''}`);
    }
    if (w.shortageShifts.length) {
      blocks.push(`• <strong>Ca thiếu nguồn đủ ĐK (${w.shortageShifts.length}):</strong> ${w.shortageShifts.map((d) => `${esc(d.shiftLabel)} (thiếu ${d.shortage})`).join('; ')}`);
    }
    if (w.partialSessionDuty?.length) {
      blocks.push(`• <strong>Chưa coi đủ tất cả các môn trong buổi (${w.partialSessionDuty.length}):</strong> ${w.partialSessionDuty.slice(0, 6).map((d) => `${esc(d.teacherName)} (${esc(d.sessionLabel)}: ${d.assignedSubjects}/${d.totalSubjects} môn)`).join('; ')}${w.partialSessionDuty.length > 6 ? '...' : ''}`);
    }
    if (blocks.length === 0) {
      return `<div class="alert-box ok" style="margin-top:10px">✅ <strong>Kiểm tra 8 quy tắc hợp lệ đạt 100%:</strong> Ưu tiên Biên chế, coi đủ tất cả các môn trong cùng buổi, không trùng ca, không 2 phòng/ca, 100% đủ ĐK lọc, đúng phòng sức khoẻ yếu, đủ GT theo quy định.</div>`;
    }
    return `<div class="alert-box danger" style="margin-top:10px">⚠️ <strong>Cảnh báo xung đột phân công (${audit.totalWarningCount} vấn đề):</strong><br/>${blocks.join('<br/>')}</div>`;
  }

  function renderAssignmentShiftTableHtml(confirmedShifts, shiftId, canEdit) {
    const sess = confirmedShifts.find((s) => s.id === shiftId) || confirmedShifts[0];
    if (!sess) return '';
    const sAssign = smartExam.assignment?.shifts?.[sess.id] || { rooms: {}, reserves: [], vp: [], gs: [], notes: {} };
    const fShift = smartExam.filterResult?.perShift?.[sess.id];
    const eligibleSet = new Set(fShift?.eligibleIds || []);
    const tMap = new Map(masterDb.teachers.map((t) => [t.id, t]));
    const proctorsPerRoom = Math.max(1, Number(smartExam.filterConfig.proctorsPerRoom) || 2);
    const roomList = Array.isArray(sess.roomList) && sess.roomList.length ? sess.roomList : Object.keys(sAssign.rooms || {});

    const tierLabelOf = (t) =>
      !t
        ? '—'
        : t.role === 'VP' || t.category === 'Nhân viên'
        ? PRIORITY_TIER.VP_NV.label
        : t.category === 'Biên chế'
        ? PRIORITY_TIER.BC.label
        : PRIORITY_TIER.TG.label;

    const isBcNvTeacher = (t) => Boolean(t && (t.category === 'Biên chế' || t.category === 'Nhân viên' || t.role === 'VP'));
    let gt1BcNv = 0;
    let gt1Tg = 0;
    let gt2BcNv = 0;
    let gt2Tg = 0;
    const flatRows = [];
    roomList.forEach((rmName) => {
      const slots = sAssign.rooms?.[rmName] || [];
      const t0 = slots[0] ? tMap.get(slots[0]) : null;
      const t1 = slots[1] ? tMap.get(slots[1]) : null;
      if (t0) {
        if (isBcNvTeacher(t0)) gt1BcNv++;
        else gt1Tg++;
      }
      if (t1) {
        if (isBcNvTeacher(t1)) gt2BcNv++;
        else gt2Tg++;
      }
      for (let i = 0; i < Math.max(proctorsPerRoom, slots.length); i++) {
        flatRows.push({
          isRes: false,
          rmName,
          sIdx: i,
          tId: slots[i] || null,
          placeLabel: `${rmName} (GT${i + 1})`,
          nkey: `${rmName}|${i}`,
        });
      }
    });
    (sAssign.reserves || []).forEach((tId, idx) => {
      flatRows.push({
        isRes: true,
        rmName: 'Dự phòng',
        sIdx: idx,
        tId,
        placeLabel: `Dự phòng #${idx + 1}`,
        nkey: `res|${idx}`,
      });
    });

    return `
      <div class="card">
        <div class="card-header">
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${confirmedShifts
              .map(
                (s) => `<button class="btn btn-sm ${s.id === sess.id ? 'btn-primary' : 'btn-outline'} s5-shift-tab" data-sid="${s.id}">
                  ${esc(s.weekday)} ${esc(s.periodOfDay)} · ${esc(s.subject)}
                </button>`
              )
              .join('')}
          </div>
          <button class="btn btn-sm btn-outline s5-add-slot-btn" data-sid="${sess.id}" ${canEdit ? '' : 'disabled'}>+ Thêm GT (Phòng / Dự phòng)</button>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;font-size:12.5px">
          <span class="badge badge-blue">GT1: <strong>${gt1BcNv}</strong> Biên chế/NV${gt1Tg > 0 ? ` · ${gt1Tg} Thỉnh giảng` : ''}</span>
          ${proctorsPerRoom >= 2 ? `<span class="badge badge-green">GT2: ${gt2BcNv > 0 ? `<strong>${gt2BcNv}</strong> Biên chế/NV dư + ` : ''}<strong>${gt2Tg}</strong> Thỉnh giảng</span>` : ''}
          <span style="color:#64748b">Cấu trúc ưu tiên: xếp hết GT1 là Biên chế/NV → dư đẩy sang GT2 → tiếp theo là Thỉnh giảng</span>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th class="c" style="width:42px">STT</th>
                <th>GIÁO VIÊN</th>
                <th>MÔN</th>
                <th>PHÂN LOẠI</th>
                <th>NHÓM ƯU TIÊN</th>
                <th>CA THI</th>
                <th>PHÒNG THI / VỊ TRÍ</th>
                <th>LÝ DO ĐIỀU CHỈNH</th>
                <th class="c" style="width:170px">THAO TÁC</th>
              </tr>
            </thead>
            <tbody>
              ${flatRows
                .map((row, idx) => {
                  const t = row.tId ? tMap.get(row.tId) : null;
                  const isIneligible = t && !eligibleSet.has(t.id);
                  const noteVal = sAssign.notes?.[row.nkey] || '';
                  return `<tr style="${isIneligible ? 'background:#fef2f2' : ''}">
                    <td class="c">${idx + 1}</td>
                    <td>
                      ${
                        t
                          ? `<strong>${esc(formatFullName(t.ho, t.ten))}</strong> <span class="badge badge-gray">${esc(t.code)}</span>${t.healthLimited ? ' <span class="badge badge-danger">❤️ Yếu</span>' : ''}${isIneligible ? ' <span class="badge badge-danger">Ngoài ĐK!</span>' : ''}`
                          : '<span style="color:#b91c1c;font-weight:600">— Trống —</span>'
                      }
                    </td>
                    <td class="c">${t ? esc(t.subject) : '—'}</td>
                    <td class="c">${t ? esc(t.category) : '—'}</td>
                    <td class="c">${t ? `<span class="badge badge-blue">${esc(tierLabelOf(t))}</span>` : '—'}</td>
                    <td style="font-size:12px">${esc(sess.weekday)} ${esc(sess.periodOfDay)} (${esc(sess.subject)})</td>
                    <td class="c"><span class="badge ${row.isRes ? 'badge-warn' : 'badge-green'}">${esc(row.placeLabel)}</span></td>
                    <td><input type="text" class="s5-note-inp" data-sid="${sess.id}" data-nkey="${esc(row.nkey)}" value="${esc(noteVal)}" placeholder="Ghi chú lý do..." ${canEdit ? '' : 'disabled'} /></td>
                    <td class="c">
                      <div style="display:flex;gap:4px;justify-content:center;flex-wrap:wrap">
                        <button class="btn btn-xs ${swapPending && swapPending.sid === sess.id && swapPending.rm === row.rmName && swapPending.sidx === row.sIdx && swapPending.isres === row.isRes ? 'btn-primary' : 'btn-outline'} s5-swap-btn" data-sid="${sess.id}" data-rm="${esc(row.rmName)}" data-sidx="${row.sIdx}" data-isres="${row.isRes ? '1' : '0'}" data-label="${esc(row.placeLabel)}" title="Chọn 2 vị trí để đổi chéo nhanh" ${canEdit ? '' : 'disabled'}>⇄</button>
                        <button class="btn btn-xs btn-outline s5-change-btn" data-sid="${sess.id}" data-rm="${esc(row.rmName)}" data-sidx="${row.sIdx}" data-isres="${row.isRes ? '1' : '0'}" ${canEdit ? '' : 'disabled'}>Đổi GV</button>
                        ${t ? `<button class="btn btn-xs btn-outline s5-move-btn" data-sid="${sess.id}" data-rm="${esc(row.rmName)}" data-sidx="${row.sIdx}" data-isres="${row.isRes ? '1' : '0'}" data-tid="${t.id}" ${canEdit ? '' : 'disabled'}>Chuyển</button>` : ''}
                        ${t ? `<button class="btn btn-xs btn-ghost-danger s5-remove-btn" data-sid="${sess.id}" data-rm="${esc(row.rmName)}" data-sidx="${row.sIdx}" data-isres="${row.isRes ? '1' : '0'}" data-tid="${t.id}" ${canEdit ? '' : 'disabled'}>Xoá</button>` : ''}
                      </div>
                    </td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>

        <div style="margin-top:10px;display:flex;gap:10px;flex-wrap:wrap;font-size:12.5px">
          ${(sAssign.vp || []).length ? `<span class="badge badge-warn">Trực VP: ${(sAssign.vp || []).map((id) => esc(formatFullName(tMap.get(id)?.ho, tMap.get(id)?.ten))).join(', ')}</span>` : ''}
          ${(sAssign.gs || []).length ? `<span class="badge badge-purple">Giám sát: ${(sAssign.gs || []).map((id) => esc(formatFullName(tMap.get(id)?.ho, tMap.get(id)?.ten))).join(', ')}</span>` : ''}
        </div>
      </div>
    `;
  }

  function openSmartAddOrReplaceModal(sess, roomName, slotIdx, isReserve) {
    const fShift = smartExam.filterResult?.perShift?.[sess.id];
    const eligibleSet = new Set(fShift?.eligibleIds || []);
    const isAddMode = roomName === null;
    const roomList = sess.roomList || [];

    const renderCandidates = (q = '') => {
      const qn = normalizeViName(q);
      return masterDb.teachers
        .filter((t) => !qn || normalizeViName(`${t.code} ${t.ho} ${t.ten} ${t.subject} ${t.category}`).includes(qn))
        .sort((a, b) => Number(eligibleSet.has(b.id)) - Number(eligibleSet.has(a.id)))
        .map((t) => {
          const ok = eligibleSet.has(t.id);
          return `<button class="picker-item" data-tid="${t.id}">
            <span>${t.healthLimited ? '❤️ ' : ''}<strong>${esc(formatFullName(t.ho, t.ten))}</strong> <span class="badge badge-gray">${esc(t.code)} · ${esc(t.subject)} · ${esc(t.category)}</span></span>
            <span class="badge ${ok ? 'badge-green' : 'badge-danger'}">${ok ? '✓ Đủ ĐK' : '⚠️ Không đủ ĐK'}</span>
          </button>`;
        })
        .join('');
    };

    openModal(
      `
      <h3 style="margin-top:0">${isAddMode ? 'Thêm Giám thị vào ca thi' : `Chọn / Thay đổi Giám thị — ${esc(roomName)}`}</h3>
      ${
        isAddMode
          ? `<div class="form-grid" style="margin-bottom:10px">
              <div class="field">
                <label>Vị trí xếp vào</label>
                <select id="add-target-select">
                  <option value="RESERVE">Đánh dấu làm Giám thị Dự phòng</option>
                  ${roomList.map((r) => `<option value="${esc(r)}">Phòng ${esc(r)}</option>`).join('')}
                </select>
              </div>
            </div>`
          : ''
      }
      <input type="text" id="sp-search" placeholder="🔍 Tìm tên, mã GV, môn, phân loại..." style="margin-bottom:8px" />
      <div id="sp-list" class="picker-list">${renderCandidates('')}</div>
      <div style="display:flex;justify-content:flex-end;margin-top:12px"><button class="btn btn-outline" id="m-cancel">Đóng</button></div>
    `,
      (box, close) => {
        const listEl = box.querySelector('#sp-list');
        const bindClicks = () => {
          listEl.querySelectorAll('.picker-item').forEach((btn) => {
            btn.onclick = () => {
              const tid = btn.dataset.tid;
              if (!smartExam.assignment.shifts[sess.id]) {
                smartExam.assignment.shifts[sess.id] = { rooms: {}, reserves: [], vp: [], gs: [], notes: {} };
              }
              const sa = smartExam.assignment.shifts[sess.id];
              if (isAddMode) {
                const target = box.querySelector('#add-target-select').value;
                if (target === 'RESERVE') {
                  sa.reserves.push(tid);
                  recordAdjustment(sess.id, 'Thêm giám thị dự phòng', tid);
                } else {
                  if (!sa.rooms[target]) sa.rooms[target] = [];
                  const emptyIdx = sa.rooms[target].findIndex((x) => !x);
                  if (emptyIdx >= 0) sa.rooms[target][emptyIdx] = tid;
                  else sa.rooms[target].push(tid);
                  recordAdjustment(sess.id, `Thêm vào phòng ${target}`, tid);
                }
              } else if (isReserve) {
                sa.reserves[slotIdx] = tid;
                recordAdjustment(sess.id, `Thay đổi dự phòng #${slotIdx + 1}`, tid);
              } else {
                if (!sa.rooms[roomName]) sa.rooms[roomName] = [];
                sa.rooms[roomName][slotIdx] = tid;
                recordAdjustment(sess.id, `Đổi GV phòng ${roomName} (GT${slotIdx + 1})`, tid);
              }
              close();
              render();
            };
          });
        };
        bindClicks();
        box.querySelector('#sp-search').oninput = (e) => {
          listEl.innerHTML = renderCandidates(e.target.value);
          bindClicks();
        };
        box.querySelector('#m-cancel').onclick = close;
      }
    );
  }

  function openMoveTeacherModal(fromSid, fromRoom, fromIdx, fromIsRes, tid) {
    const confirmedShifts = smartExam.shifts.filter((s) => s.confirmed);
    const t = masterDb.teachers.find((x) => x.id === tid);
    openModal(
      `
      <h3 style="margin-top:0">Chuyển phòng / Chuyển ca / Đánh dấu dự phòng</h3>
      <p style="font-size:13px">Giáo viên: <strong>${t ? esc(formatFullName(t.ho, t.ten)) : ''}</strong> (hiện tại: ${esc(fromRoom)})</p>
      <div class="form-grid">
        <div class="field">
          <label>Chuyển sang Ca thi</label>
          <select id="mv-shift">${confirmedShifts.map((s) => `<option value="${s.id}" ${s.id === fromSid ? 'selected' : ''}>${esc(s.weekday)} ${esc(s.periodOfDay)} - ${esc(s.subject)}</option>`).join('')}</select>
        </div>
        <div class="field">
          <label>Vị trí mới</label>
          <select id="mv-place"></select>
        </div>
        <div class="field" style="grid-column:1 / -1">
          <label>Lý do điều chỉnh</label>
          <input type="text" id="mv-reason" placeholder="VD: Điều chuyển hỗ trợ phòng ưu tiên..." />
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button class="btn btn-outline" id="m-cancel">Huỷ</button>
        <button class="btn btn-primary" id="m-apply">Xác nhận chuyển</button>
      </div>
    `,
      (box, close) => {
        const shiftSel = box.querySelector('#mv-shift');
        const placeSel = box.querySelector('#mv-place');
        const rebuildPlaces = () => {
          const sObj = confirmedShifts.find((x) => x.id === shiftSel.value);
          const rms = sObj?.roomList || [];
          placeSel.innerHTML = `<option value="RESERVE">⭐ Chuyển sang Dự phòng</option>${rms.map((r) => `<option value="${esc(r)}">Phòng ${esc(r)}</option>`).join('')}`;
        };
        rebuildPlaces();
        shiftSel.onchange = rebuildPlaces;
        box.querySelector('#m-cancel').onclick = close;
        box.querySelector('#m-apply').onclick = () => {
          const toSid = shiftSel.value;
          const toPlace = placeSel.value;
          const reason = box.querySelector('#mv-reason').value.trim();
          const fromSa = smartExam.assignment.shifts[fromSid];
          if (fromIsRes) fromSa.reserves.splice(fromIdx, 1);
          else if (fromSa.rooms?.[fromRoom]) fromSa.rooms[fromRoom][fromIdx] = null;

          if (!smartExam.assignment.shifts[toSid]) {
            smartExam.assignment.shifts[toSid] = { rooms: {}, reserves: [], vp: [], gs: [], notes: {} };
          }
          const toSa = smartExam.assignment.shifts[toSid];
          if (toPlace === 'RESERVE') {
            toSa.reserves.push(tid);
            if (reason) toSa.notes[`res|${toSa.reserves.length - 1}`] = reason;
          } else {
            if (!toSa.rooms[toPlace]) toSa.rooms[toPlace] = [];
            const emptyIdx = toSa.rooms[toPlace].findIndex((x) => !x);
            const targetIdx = emptyIdx >= 0 ? emptyIdx : toSa.rooms[toPlace].length;
            toSa.rooms[toPlace][targetIdx] = tid;
            if (reason) toSa.notes[`${toPlace}|${targetIdx}`] = reason;
          }
          recordAdjustment(toSid, `Chuyển từ ${fromRoom} → ${toPlace}${reason ? ` (${reason})` : ''}`, tid);
          close();
          render();
          toast('Đã chuyển vị trí giám thị.');
        };
      }
    );
  }

  function openComparePlansModal() {
    const candidates = [
      ...smartExam.plans,
      ...(smartExam.assignment ? [{ id: 'CUR', name: 'Bảng đang chỉnh hiện tại', assignment: smartExam.assignment }] : []),
    ];
    if (candidates.length < 2) return;
    let idA = candidates[0].id;
    let idB = candidates[1].id;

    const renderDiffHtml = () => {
      const pA = candidates.find((p) => p.id === idA);
      const pB = candidates.find((p) => p.id === idB);
      const cmp = compareAssignmentPlans(pA, pB, smartExam.shifts, masterDb.teachers);
      return `
        <p style="font-size:13px">Khác biệt tìm thấy: <strong>${cmp.diffCount}</strong> vị trí giữa <strong>${esc(cmp.planAName)}</strong> và <strong>${esc(cmp.planBName)}</strong>.</p>
        <div class="table-wrap" style="max-height:300px">
          <table class="data-table">
            <thead><tr><th>Ca thi</th><th>Vị trí</th><th>${esc(cmp.planAName)}</th><th>${esc(cmp.planBName)}</th></tr></thead>
            <tbody>
              ${cmp.diffs.length === 0 ? '<tr><td colspan="4" class="c">Hai phương án giống nhau hoàn toàn.</td></tr>' : cmp.diffs.map((d) => `<tr><td>${esc(d.shiftLabel)}</td><td class="c">${esc(d.place)}</td><td>${esc(d.valueA)}</td><td>${esc(d.valueB)}</td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      `;
    };

    openModal(
      `
      <h3 style="margin-top:0">So sánh hai Phương án phân công</h3>
      <div class="form-grid" style="margin-bottom:10px">
        <div class="field"><label>Phương án A</label><select id="cmp-a">${candidates.map((c) => `<option value="${c.id}" ${c.id === idA ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Phương án B</label><select id="cmp-b">${candidates.map((c) => `<option value="${c.id}" ${c.id === idB ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
      </div>
      <div id="cmp-body">${renderDiffHtml()}</div>
      <div style="display:flex;justify-content:flex-end;margin-top:12px"><button class="btn btn-outline" id="m-cancel">Đóng</button></div>
    `,
      (box, close) => {
        const update = () => {
          idA = box.querySelector('#cmp-a').value;
          idB = box.querySelector('#cmp-b').value;
          box.querySelector('#cmp-body').innerHTML = renderDiffHtml();
        };
        box.querySelector('#cmp-a').onchange = update;
        box.querySelector('#cmp-b').onchange = update;
        box.querySelector('#m-cancel').onclick = close;
      }
    );
  }

  function openUnlockExamModal() {
    if (smartMeta.auth?.role !== 'admin') {
      toast('Chỉ Quản trị viên (Admin) mới có quyền mở khoá bảng đã chốt.', 'warn');
      return;
    }
    const pin = smartMeta.auth?.adminPin || '';
    if (!pin) {
      smartExam.finalized.locked = false;
      logAndSave('Mở khoá bảng phân công', smartExam.examInfo.examName);
      render();
      toast('Đã mở khoá để Admin chỉnh sửa.');
      return;
    }
    openModal(
      `
      <h3 style="margin-top:0">Xác nhận mã PIN Quản trị viên để Mở khoá</h3>
      <div class="field"><label>Nhập mã PIN Admin</label><input id="pin-check" type="password" /></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button class="btn btn-outline" id="m-cancel">Huỷ</button>
        <button class="btn btn-primary" id="m-ok">Mở khoá</button>
      </div>
    `,
      (box, close) => {
        box.querySelector('#m-cancel').onclick = close;
        box.querySelector('#m-ok').onclick = () => {
          if (box.querySelector('#pin-check').value !== pin) {
            toast('Sai mã PIN Quản trị viên.', 'err');
            return;
          }
          smartExam.finalized.locked = false;
          logAndSave('Mở khoá bảng phân công (PIN)', smartExam.examInfo.examName);
          close();
          render();
          toast('Đã mở khoá kỳ thi.');
        };
      }
    );
  }

  // ==========================================================================
  // S6: XUẤT 5 FILE QUYẾT ĐỊNH (1A/1B/2/3/4), DASHBOARD & 8 BÁO CÁO MỞ RỘNG
  // ==========================================================================
  function renderStep6(main) {
    const activeTeachers = getSelectedMasterTeachers();
    const effCfg = getEffectiveFilterConfig();
    const lvRes = smartExam.leaveData
      ? matchMatrixToMaster(smartExam.leaveData, activeTeachers, smartExam.leaveMatchOverrides || {}, masterDb.teachers)
      : null;
    const audit = auditSmartAssignment(smartExam.shifts, smartExam.assignment, smartExam.filterResult, activeTeachers, effCfg, smartExam.leaveData, lvRes);
    const k = audit.kpis;
    const catMax = Math.max(1, audit.categoryShiftCounts.VP_NV, audit.categoryShiftCounts.BC, audit.categoryShiftCounts.TG);
    const topWorkload = audit.workloadList.slice(0, 15);
    const maxTeacherShifts = Math.max(1, ...topWorkload.map((w) => w.totalShifts));

    const officialBuilt = bridge.buildOfficialCouncil ? bridge.buildOfficialCouncil(smartExam, masterDb) : null;
    const officialCouncil = officialBuilt?.council || null;
    const officialSchedule = officialBuilt?.schedule || null;
    const officialAppMeta = bridge.getAppMeta();
    const officialExp = bridge.officialExport;

    if (
      officialCouncil &&
      officialSessionFilter !== 'ALL' &&
      !(officialCouncil.sessions || []).some((s) => s.id === officialSessionFilter)
    ) {
      officialSessionFilter = officialCouncil.sessions?.[0]?.id || 'ALL';
    }

    const officialNames = officialCouncil && officialExp ? officialExp.getExportFilenames(officialCouncil) : {};
    const officialDocs = [
      {
        id: 'f1a',
        title: '1A. DS Giám thị coi thi (Phòng GT1 - GT2)',
        sub: 'Phân công từng phòng mỗi buổi + Sheet Tổng hợp theo GV (A4 Ngang)',
        file: officialNames.f1a,
      },
      {
        id: 'f1b',
        title: '1B. DS Giám thị đính kèm Quyết định (x / VP)',
        sub: 'Chỉ xuất danh sách GV tham gia coi thi / trực VP / GS, COUNTIF tự động (A4 Ngang)',
        file: officialNames.f1b,
      },
      {
        id: 'f2',
        title: '2. Biên bản Giao nhận Đề thi (GT1 ký nhận)',
        sub: 'Tên phòng thi, số đề thi, tên GT1 và ô ký nhận — Năm học tách hàng chuẩn (A4 Dọc)',
        file: officialNames.f2,
      },
      {
        id: 'f3',
        title: '3. Biên bản Thu bài thi tại phòng Hội đồng',
        sub: 'Header 3 tầng: Số thí sinh / Số bài thi / Số tờ / Chữ ký GT1 & GT2 (A4 Ngang)',
        file: officialNames.f3,
      },
      {
        id: 'f4',
        title: '4. Bảng Điểm danh Thí sinh các phòng thi',
        sub: 'Cột Ghi tên + Lớp rộng, Vắng, Dự thi và Chữ ký GT1 & GT2 (A4 Ngang)',
        file: officialNames.f4,
      },
    ];

    const officialPreviewHtml =
      step6SubTab === 'official5' && officialCouncil && officialSchedule && officialExp
        ? officialExp.renderPreviewHtml(officialDocType, officialSessionFilter, officialCouncil, officialSchedule, officialAppMeta)
        : '';

    const smartReportPreviewHtml =
      step6SubTab === 'reports8' ? renderSmartReportPrintHtml(selectedReportId, smartExam, activeTeachers) : '';

    const lookupQ = normalizeViName(teacherLookupQuery);
    const lookupMatches = lookupQ
      ? audit.workloadList.filter((w) => normalizeViName(`${w.teacher.code} ${formatFullName(w.teacher.ho, w.teacher.ten)}`).includes(lookupQ)).slice(0, 8)
      : [];

    const official5Html = !officialCouncil || !officialSchedule
      ? `<div class="card" style="text-align:center;padding:36px;color:#475569">
          <div style="font-size:15px;font-weight:700;color:#0f172a;margin-bottom:6px">Chưa có bảng phân công giám thị để xuất 5 File Quyết định</div>
          <p style="margin:0 0 14px;font-size:13px">Hãy quay lại <strong>Bước 5</strong> và bấm <strong>⚡ Đề xuất tự động</strong> trước khi xuất bộ 5 file chuẩn (1A / 1B / 2 / 3 / 4).</p>
          <button class="btn btn-primary" id="s6-go-step5">← Đi tới Bước 5: Phân công Giám thị</button>
        </div>`
      : `
        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Bộ 5 File Excel Chuẩn Quyết Định (1A / 1B / 2 / 3 / 4) &amp; In A4 / PDF</h2>
              <p class="card-desc">Đồng bộ tự động từ bảng phân công thông minh (<strong>${officialCouncil.teachers.length} GV tham gia</strong> · <strong>${officialCouncil.sessions.length} ca thi</strong>). Chọn biểu mẫu để xem trước, tải Excel hoặc in trực tiếp.</p>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <label style="font-size:12.5px;display:flex;align-items:center;gap:6px;color:#334155;font-weight:600">
                Đề dự phòng/phòng (File 2):
                <input type="number" id="s6-extra-papers" value="${Number(officialAppMeta.extraPapersPerRoom) || 0}" min="0" max="5" style="width:64px" />
              </label>
              <button class="btn btn-success" id="s6-dl-official-zip">📦 Tải trọn bộ 5 file (.zip)</button>
              <button class="btn btn-primary" id="s6-print-official">🖨️ In / Lưu PDF mẫu đang xem</button>
            </div>
          </div>

          <div class="export-grid">
            ${officialDocs
              .map(
                (d) => `
              <div class="export-card ${officialDocType === d.id ? 'active' : ''}">
                <div>
                  <div class="export-card-title">${d.title}</div>
                  <div class="export-card-sub">${d.sub}</div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <button class="btn btn-xs ${officialDocType === d.id ? 'btn-primary' : 'btn-outline'} s6-off-prev-btn" data-doc="${d.id}">👁️ Xem trước</button>
                  <button class="btn btn-xs btn-success s6-off-dl-btn" data-doc="${d.id}">⬇ Tải Excel</button>
                </div>
              </div>
            `
              )
              .join('')}
          </div>

          ${
            officialDocType !== 'f1b'
              ? `<div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap">
                  <strong style="font-size:13px">Buổi thi hiển thị khi xem trước / in:</strong>
                  <select id="s6-off-sess-filter" style="max-width:360px">
                    <option value="ALL" ${officialSessionFilter === 'ALL' ? 'selected' : ''}>Tất cả các buổi (${officialCouncil.sessions.length} buổi)</option>
                    ${officialCouncil.sessions
                      .map(
                        (s) =>
                          `<option value="${s.id}" ${officialSessionFilter === s.id ? 'selected' : ''}>${esc(s.code)}: ${esc(s.subject)} (${esc(s.date)})</option>`
                      )
                      .join('')}
                  </select>
                </div>`
              : ''
          }

          <div class="preview-viewport">${officialPreviewHtml}</div>
        </div>
      `;

    const dashboardHtml = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Dashboard Thống kê &amp; Kiểm soát Phân công</h2>
            <p class="card-desc">Tổng quan nhân sự, số ca, biểu đồ phân bổ &amp; tra cứu nhanh lịch trực từng giáo viên.</p>
          </div>
        </div>

        <div class="kpi-grid">
          <div class="kpi-card"><div class="kpi-label">Tổng GV gốc</div><div class="kpi-val">${k.totalMasterTeachers}</div></div>
          <div class="kpi-card"><div class="kpi-label">VP + Nhân viên</div><div class="kpi-val">${k.vpNvCount}</div></div>
          <div class="kpi-card"><div class="kpi-label">Biên chế</div><div class="kpi-val">${k.bienCheCount}</div></div>
          <div class="kpi-card"><div class="kpi-label">Thỉnh giảng</div><div class="kpi-val">${k.thinhGiangCount}</div></div>
          <div class="kpi-card"><div class="kpi-label">Tổng ngày thi</div><div class="kpi-val">${k.totalExamDays}</div></div>
          <div class="kpi-card"><div class="kpi-label">Tổng ca thi</div><div class="kpi-val">${k.totalShifts}</div></div>
          <div class="kpi-card"><div class="kpi-label">Tổng lượt phòng thi</div><div class="kpi-val">${k.totalRooms}</div></div>
          <div class="kpi-card"><div class="kpi-label">Tổng GT cần</div><div class="kpi-val">${k.totalRequiredProctors}</div></div>
          <div class="kpi-card ok"><div class="kpi-label">Đã phân công</div><div class="kpi-val">${k.totalAssignedProctors}</div></div>
          <div class="kpi-card ${k.missingProctors > 0 ? 'err' : 'ok'}"><div class="kpi-label">GT còn thiếu</div><div class="kpi-val">${k.missingProctors}</div></div>
          <div class="kpi-card"><div class="kpi-label">Số GV dự phòng</div><div class="kpi-val">${k.reserveTeachersCount}</div></div>
          <div class="kpi-card ${k.unassignedTeachersCount > 0 ? 'warn' : ''}"><div class="kpi-label">GV chưa phân công</div><div class="kpi-val">${k.unassignedTeachersCount}</div></div>
        </div>

        <div class="grid-2" style="margin-top:14px">
          <div class="chart-card">
            <h4 style="margin:0 0 10px">📊 Biểu đồ lượt trực theo Phân loại GV</h4>
            ${[
              ['Nhóm 1: VP + Nhân viên', audit.categoryShiftCounts.VP_NV || 0, '#d97706'],
              ['Nhóm 2: Biên chế', audit.categoryShiftCounts.BC || 0, '#059669'],
              ['Nhóm 3: Thỉnh giảng', audit.categoryShiftCounts.TG || 0, '#1d4ed8'],
            ]
              .map(
                ([lbl, val, color]) => `
              <div class="chart-row">
                <div class="chart-lbl">${lbl}</div>
                <div class="chart-track"><div class="chart-bar" style="width:${Math.round((val / catMax) * 100)}%;background:${color}"></div></div>
                <div class="chart-val">${val} lượt</div>
              </div>
            `
              )
              .join('')}
          </div>

          <div class="chart-card">
            <h4 style="margin:0 0 10px">📊 Biểu đồ số ca trực theo Giáo viên (Top 15)</h4>
            <div style="max-height:220px;overflow-y:auto">
              ${topWorkload
                .map(
                  (w) => `
                <div class="chart-row">
                  <div class="chart-lbl">${esc(formatFullName(w.teacher.ho, w.teacher.ten))}</div>
                  <div class="chart-track"><div class="chart-bar" style="width:${Math.round((w.totalShifts / maxTeacherShifts) * 100)}%;background:#2563eb"></div></div>
                  <div class="chart-val">${w.totalShifts} ca</div>
                </div>
              `
                )
                .join('')}
            </div>
          </div>
        </div>

        <div style="margin-top:16px">
          <label style="font-weight:700;font-size:13px;display:block;margin-bottom:6px">🔎 Tra cứu nhanh lịch trực của từng Giáo viên:</label>
          <input type="text" id="s6-lookup" value="${esc(teacherLookupQuery)}" placeholder="Gõ tên hoặc mã GV để xem lịch trực toàn kỳ..." style="max-width:400px" />
          <div id="s6-lookup-res" style="margin-top:8px">
            ${
              lookupMatches.length > 0
                ? lookupMatches
                    .map(
                      (w) => `<div class="alert-box info" style="margin-bottom:6px">
                        <strong>${esc(w.teacher.code)} · ${esc(formatFullName(w.teacher.ho, w.teacher.ten))}</strong> (${esc(w.teacher.subject)} · ${esc(w.teacher.category)}): <strong>${w.totalShifts} ca</strong> —
                        ${w.details.map((d) => `${esc(d.shiftLabel)} → <strong>${esc(d.roomName)}</strong>`).join(' | ') || 'Chưa được phân công'}
                      </div>`
                    )
                    .join('')
                : teacherLookupQuery
                ? '<div style="font-size:12.5px;color:#64748b">Không tìm thấy giáo viên khớp.</div>'
                : ''
            }
          </div>
        </div>
      </div>
    `;

    const reports8Html = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">8 Biểu mẫu &amp; Báo cáo Phân tích Hành chính (Excel .xlsx / PDF / In A4)</h2>
            <p class="card-desc">Đầy đủ tiêu đề Hội đồng, năm học, người lập bảng, người duyệt &amp; chân trang đã thiết lập ở Bước 2.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-success" id="s6-dl-zip">📦 Tải trọn bộ 8 báo cáo (.zip)</button>
            <button class="btn btn-primary" id="s6-print">🖨️ In / Lưu PDF báo cáo đang xem</button>
          </div>
        </div>

        <div class="export-grid">
          ${SMART_REPORT_DEFS.map(
            (d) => `
            <div class="export-card ${selectedReportId === d.id ? 'active' : ''}">
              <div>
                <div class="export-card-title">${esc(d.title)}</div>
                <div class="export-card-sub">${esc(d.sub)}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button class="btn btn-xs ${selectedReportId === d.id ? 'btn-primary' : 'btn-outline'} s6-prev-btn" data-rid="${d.id}">👁️ Xem trước</button>
                <button class="btn btn-xs btn-success s6-dl-btn" data-rid="${d.id}">⬇ Excel</button>
              </div>
            </div>
          `
          ).join('')}
        </div>

        <div class="preview-viewport">${smartReportPreviewHtml}</div>
      </div>
    `;

    main.innerHTML = `
      <div class="subtab-bar">
        <button class="subtab-btn ${step6SubTab === 'official5' ? 'active' : ''}" data-s6tab="official5">📄 5 File Quyết định (1A / 1B / 2 / 3 / 4)</button>
        <button class="subtab-btn ${step6SubTab === 'dashboard' ? 'active' : ''}" data-s6tab="dashboard">📊 Dashboard &amp; Tra cứu GV</button>
        <button class="subtab-btn ${step6SubTab === 'reports8' ? 'active' : ''}" data-s6tab="reports8">📑 8 Báo cáo phân tích mở rộng</button>
      </div>

      ${step6SubTab === 'official5' ? official5Html : step6SubTab === 'dashboard' ? dashboardHtml : reports8Html}

      <div class="step-footer">
        <button class="btn btn-outline" id="s6-prev">← Bước 5: Phân công &amp; Chốt</button>
        <button class="btn btn-primary" id="s6-next">Tiếp theo: Bước 7 — Lịch sử &amp; Phân quyền →</button>
      </div>
    `;

    main.querySelectorAll('.subtab-btn').forEach((b) => {
      b.onclick = () => {
        step6SubTab = b.dataset.s6tab;
        render();
      };
    });

    const goStep5Btn = document.getElementById('s6-go-step5');
    if (goStep5Btn) {
      goStep5Btn.onclick = () => {
        smartStep = 5;
        render();
      };
    }

    if (step6SubTab === 'official5' && officialCouncil && officialSchedule && officialExp) {
      const extraInp = document.getElementById('s6-extra-papers');
      if (extraInp) {
        extraInp.onchange = (e) => {
          officialAppMeta.extraPapersPerRoom = Math.max(0, parseInt(e.target.value, 10) || 0);
          persistAll();
          render();
        };
      }

      main.querySelectorAll('.s6-off-prev-btn').forEach((btn) => {
        btn.onclick = () => {
          officialDocType = btn.dataset.doc;
          render();
        };
      });

      const sessSel = document.getElementById('s6-off-sess-filter');
      if (sessSel) {
        sessSel.onchange = () => {
          officialSessionFilter = sessSel.value;
          render();
        };
      }

      main.querySelectorAll('.s6-off-dl-btn').forEach((btn) => {
        btn.onclick = async () => {
          const docId = btn.dataset.doc;
          try {
            if (docId === 'f1a') {
              downloadBlob(await officialExp.buildFile1A_AssignmentXlsx(officialCouncil, officialSchedule, officialAppMeta), officialNames.f1a);
            } else if (docId === 'f1b') {
              downloadBlob(await officialExp.buildFile1B_DecisionRosterXlsx(officialCouncil, officialAppMeta, officialSchedule), officialNames.f1b);
            } else if (docId === 'f2') {
              downloadBlob(await officialExp.buildFile2_ExamPaperReceiptXlsx(officialCouncil, officialSchedule, officialAppMeta), officialNames.f2);
            } else if (docId === 'f3') {
              downloadBlob(await officialExp.buildFile3_PaperCollectionXlsx(officialCouncil, officialSchedule, officialAppMeta), officialNames.f3);
            } else if (docId === 'f4') {
              downloadBlob(await officialExp.buildFile4_AttendanceXlsx(officialCouncil, officialSchedule, officialAppMeta), officialNames.f4);
            }
            toast('Đã xuất file Excel chuẩn QĐ thành công!');
          } catch (err) {
            console.error(err);
            toast(err.message || 'Lỗi khi xuất Excel.', 'err');
          }
        };
      });

      document.getElementById('s6-dl-official-zip').onclick = async () => {
        try {
          const zipBytes = await officialExp.buildAllFilesZip(officialCouncil, officialSchedule, officialAppMeta);
          downloadBlob(zipBytes, officialNames.zip, 'application/zip');
          toast('Đã tải trọn bộ 5 file Quyết định (.zip)!');
        } catch (err) {
          console.error(err);
          toast(err.message || 'Lỗi khi nén bộ file.', 'err');
        }
      };

      document.getElementById('s6-print-official').onclick = () => {
        const orient = officialExp.getDocOrientation(officialDocType);
        document.getElementById('dynamic-print-page').textContent = `@page { size: A4 ${orient}; }`;
        document.getElementById('print-root').innerHTML = officialPreviewHtml;
        window.print();
      };
    }

    if (step6SubTab === 'dashboard') {
      document.getElementById('s6-lookup').oninput = (e) => {
        teacherLookupQuery = e.target.value;
        const qn = normalizeViName(teacherLookupQuery);
        const matches = qn ? audit.workloadList.filter((w) => normalizeViName(`${w.teacher.code} ${formatFullName(w.teacher.ho, w.teacher.ten)}`).includes(qn)).slice(0, 8) : [];
        document.getElementById('s6-lookup-res').innerHTML =
          matches.length > 0
            ? matches
                .map(
                  (w) => `<div class="alert-box info" style="margin-bottom:6px">
                    <strong>${esc(w.teacher.code)} · ${esc(formatFullName(w.teacher.ho, w.teacher.ten))}</strong> (${esc(w.teacher.subject)} · ${esc(w.teacher.category)}): <strong>${w.totalShifts} ca</strong> —
                    ${w.details.map((d) => `${esc(d.shiftLabel)} → <strong>${esc(d.roomName)}</strong>`).join(' | ') || 'Chưa được phân công'}
                  </div>`
                )
                .join('')
            : teacherLookupQuery
            ? '<div style="font-size:12.5px;color:#64748b">Không tìm thấy giáo viên khớp.</div>'
            : '';
      };
    }

    if (step6SubTab === 'reports8') {
      main.querySelectorAll('.s6-prev-btn').forEach((b) => {
        b.onclick = () => {
          selectedReportId = b.dataset.rid;
          render();
        };
      });
      main.querySelectorAll('.s6-dl-btn').forEach((b) => {
        b.onclick = async () => {
          const rid = b.dataset.rid;
          const bytes = await buildSingleSmartReportXlsx(rid, smartExam, activeTeachers);
          downloadBlob(bytes, `BaoCao_${rid}.xlsx`);
          toast(`Đã xuất file Excel: BaoCao_${rid}.xlsx`);
        };
      });

      document.getElementById('s6-dl-zip').onclick = async () => {
        const zipBytes = await buildSmartReportsZip(smartExam, activeTeachers);
        downloadBlob(zipBytes, 'Tron_Bo_8_Bao_Cao_Smart.zip', 'application/zip');
        toast('Đã tải trọn bộ 8 báo cáo Excel (.zip)!');
      };

      document.getElementById('s6-print').onclick = () => {
        const def = SMART_REPORT_DEFS.find((d) => d.id === selectedReportId) || SMART_REPORT_DEFS[0];
        document.getElementById('dynamic-print-page').textContent = `@page { size: A4 ${def.orient}; }`;
        document.getElementById('print-root').innerHTML = smartReportPreviewHtml;
        window.print();
      };
    }

    document.getElementById('s6-prev').onclick = () => {
      smartStep = 5;
      render();
    };
    document.getElementById('s6-next').onclick = () => {
      smartStep = 7;
      render();
    };
  }

  // ==========================================================================
  // S7: LỊCH SỬ KỲ THI, PHÂN QUYỀN & NHẬT KÝ THAO TÁC
  // ==========================================================================
  function renderStep7(main) {
    const auth = smartMeta.auth || { role: 'admin', userName: 'Quản trị viên', adminPin: '' };
    const canClone = canPerform(smartMeta, 'clone_exam', null);
    const isAdmin = auth.role === 'admin';
    const logs = (smartMeta.activityLog || []).filter(
      (l) => !logFilter.trim() || normalizeViName(`${l.action} ${l.detail} ${l.user}`).includes(normalizeViName(logFilter))
    );

    main.innerHTML = `
      <div class="grid-2">
        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">🔐 Phân quyền &amp; Người thực hiện</h2>
              <p class="card-desc">3 cấp quyền: <strong>Quản trị viên</strong> (toàn quyền + mở khoá), <strong>Phụ trách kỳ thi</strong> (tạo/lọc/điều chỉnh), <strong>Người xem</strong> (chỉ xem &amp; tải báo cáo).</p>
            </div>
          </div>
          <div class="form-grid">
            <div class="field">
              <label>Vai trò đang đăng nhập</label>
              <select id="s7-role">
                <option value="admin" ${auth.role === 'admin' ? 'selected' : ''}>Quản trị viên (Admin)</option>
                <option value="manager" ${auth.role === 'manager' ? 'selected' : ''}>Người phụ trách kỳ thi</option>
                <option value="viewer" ${auth.role === 'viewer' ? 'selected' : ''}>Người xem (Chỉ xem)</option>
              </select>
            </div>
            <div class="field">
              <label>Tên người thực hiện (ghi vào nhật ký &amp; hồ sơ)</label>
              <input type="text" id="s7-username" value="${esc(auth.userName || '')}" />
            </div>
            <div class="field">
              <label>Mã PIN bảo vệ quyền Admin (tuỳ chọn)</label>
              <input type="password" id="s7-pin" value="${esc(auth.adminPin || '')}" placeholder="Để trống nếu không khoá PIN" ${isAdmin ? '' : 'disabled'} />
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">💾 Sao lưu &amp; Khôi phục toàn bộ Dữ liệu</h2>
              <p class="card-desc">Lưu cả DS giáo viên gốc, mẫu, hồ sơ lịch sử, nhật ký &amp; kỳ thi hiện tại sang máy khác.</p>
            </div>
          </div>
          <div style="display:flex;gap:10px;flex-wrap:wrap">
            <button class="btn btn-primary" id="s7-backup-btn">💾 Tải bản sao lưu toàn hệ thống (.json)</button>
            <button class="btn btn-outline" id="s7-archive-now" ${canClone ? '' : 'disabled'}>📥 Lưu kỳ thi hiện tại vào Lịch sử</button>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">📚 Hồ sơ Lịch sử các Kỳ thi (${smartMeta.examHistory.length} hồ sơ)</h2>
            <p class="card-desc">Mỗi kỳ thi lưu thành hồ sơ riêng bất biến (gồm snapshot DS giáo viên tại thời điểm phân công, file lịch thi gốc, ca đã xác nhận, ma trận, kết quả lọc &amp; phân công). Không bị ghi đè khi tạo kỳ mới.</p>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>STT</th><th>Tên kỳ thi</th><th>Hội đồng</th><th>Thời gian lưu</th><th>Người thực hiện</th><th>Số ca / GV</th><th>Trạng thái</th><th class="c">Thao tác</th></tr>
            </thead>
            <tbody>
              ${
                smartMeta.examHistory.length === 0
                  ? '<tr><td colspan="8" class="c" style="padding:18px;color:#64748b">Chưa có hồ sơ kỳ thi nào được lưu. Bấm "Chốt phân công chính thức" ở Bước 5 hoặc "Lưu kỳ thi hiện tại vào Lịch sử".</td></tr>'
                  : smartMeta.examHistory
                      .map(
                        (h, i) => `
                  <tr>
                    <td class="c">${i + 1}</td>
                    <td><strong>${esc(h.examInfo?.examName)}</strong><div style="font-size:11.5px;color:#64748b">${esc(h.examInfo?.schoolYear)}</div></td>
                    <td>${esc(h.examInfo?.councilName)}</td>
                    <td style="font-size:12px">${esc(formatDateTimeVi(h.savedAt))}</td>
                    <td>${esc(h.savedBy)}</td>
                    <td class="c">${h.confirmedShifts?.length || 0} ca · ${h.masterTeachersSnapshot?.length || 0} GV</td>
                    <td class="c">${h.locked ? '<span class="badge badge-danger">🔒 Đã chốt</span>' : '<span class="badge badge-blue">Lưu trữ</span>'}</td>
                    <td class="c">
                      <div style="display:flex;gap:4px;justify-content:center">
                        <button class="btn btn-xs btn-outline s7-hist-view" data-hid="${h.id}">👁️ Xem</button>
                        <button class="btn btn-xs btn-primary s7-hist-clone" data-hid="${h.id}" ${canClone ? '' : 'disabled'}>📋 Sao chép kỳ mới</button>
                        <button class="btn btn-xs btn-ghost-danger s7-hist-del" data-hid="${h.id}" ${isAdmin ? '' : 'disabled'}>Xoá</button>
                      </div>
                    </td>
                  </tr>
                `
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div><h2 class="card-title">📝 Nhật ký Thao tác (${smartMeta.activityLog.length} dòng)</h2></div>
          <input type="text" id="s7-log-filter" value="${esc(logFilter)}" placeholder="🔍 Lọc nhật ký..." style="max-width:260px" />
        </div>
        <div class="table-wrap" style="max-height:260px">
          <table class="data-table">
            <thead><tr><th>Thời gian</th><th>Người / Vai trò</th><th>Hành động</th><th>Chi tiết</th></tr></thead>
            <tbody>
              ${logs
                .slice(0, 120)
                .map(
                  (l) => `<tr>
                    <td style="font-size:12px;white-space:nowrap">${esc(formatDateTimeVi(l.at))}</td>
                    <td style="font-size:12px">${esc(l.user)} (${esc(l.role)})</td>
                    <td><strong>${esc(l.action)}</strong></td>
                    <td style="font-size:12px">${esc(l.detail)}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="step-footer">
        <button class="btn btn-outline" id="s7-prev">← Bước 6: Dashboard &amp; Báo cáo</button>
        <span></span>
      </div>
    `;

    document.getElementById('s7-role').onchange = (e) => {
      const targetRole = e.target.value;
      const pin = smartMeta.auth?.adminPin || '';
      if (targetRole === 'admin' && pin) {
        const entered = window.prompt('Nhập mã PIN Quản trị viên:');
        if (entered !== pin) {
          toast('Sai mã PIN Quản trị viên.', 'err');
          render();
          return;
        }
      }
      smartMeta.auth.role = targetRole;
      smartMeta.auth.userName = ROLES[targetRole]?.label || targetRole;
      logAndSave('Chuyển vai trò', smartMeta.auth.userName);
      render();
      toast(`Đã chuyển sang vai trò: ${smartMeta.auth.userName}`);
    };

    document.getElementById('s7-username').onchange = (e) => {
      smartMeta.auth.userName = e.target.value.trim() || ROLES[smartMeta.auth.role]?.label;
      saveSmartMeta(smartMeta);
      if (bridge.onSmartStateMutated) bridge.onSmartStateMutated();
    };

    document.getElementById('s7-pin').onchange = (e) => {
      if (!requirePerm('manage_pin')) return;
      smartMeta.auth.adminPin = e.target.value;
      logAndSave('Cập nhật mã PIN Admin', e.target.value ? 'Đã đặt PIN' : 'Đã xoá PIN');
      toast('Đã lưu cài đặt mã PIN Admin.');
    };

    document.getElementById('s7-backup-btn').onclick = () => {
      document.getElementById('btn-save-json')?.click();
    };

    document.getElementById('s7-archive-now').onclick = () => {
      if (!requirePerm('clone_exam')) return;
      const h = archiveExamToHistory(smartMeta, smartExam, masterDb, 'Lưu hồ sơ thủ công');
      logAndSave('Lưu hồ sơ kỳ thi', h?.examInfo?.examName || '');
      render();
      toast('Đã lưu kỳ thi vào Hồ sơ Lịch sử (hồ sơ cũ vẫn giữ nguyên).');
    };

    main.querySelectorAll('.s7-hist-view').forEach((btn) => {
      btn.onclick = () => {
        const h = smartMeta.examHistory.find((x) => x.id === btn.dataset.hid);
        if (!h) return;
        openModal(
          `
          <h3 style="margin-top:0">Hồ sơ lưu trữ: ${esc(h.examInfo?.examName)}</h3>
          <p style="font-size:13px">Hội đồng: <strong>${esc(h.examInfo?.councilName)}</strong> · Năm học: ${esc(h.examInfo?.schoolYear)} · Lưu lúc ${esc(formatDateTimeVi(h.savedAt))} bởi ${esc(h.savedBy)}</p>
          <div class="kpi-grid">
            <div class="kpi-card"><div class="kpi-label">Snapshot DS GV lúc đó</div><div class="kpi-val">${h.masterTeachersSnapshot?.length || 0}</div></div>
            <div class="kpi-card"><div class="kpi-label">File lịch thi gốc</div><div class="kpi-val" style="font-size:14px">${esc(h.originalScheduleFile?.fileName || 'Thủ công')}</div></div>
            <div class="kpi-card"><div class="kpi-label">Ca thi đã xác nhận</div><div class="kpi-val">${h.confirmedShifts?.length || 0}</div></div>
            <div class="kpi-card"><div class="kpi-label">Lần điều chỉnh</div><div class="kpi-val">${h.adjustments?.length || 0}</div></div>
          </div>
          <h4 style="margin:12px 0 6px">Nhật ký điều chỉnh trong hồ sơ</h4>
          <div class="table-wrap" style="max-height:180px">
            <table class="data-table">
              <thead><tr><th>Thời gian</th><th>Người sửa</th><th>Nội dung</th></tr></thead>
              <tbody>${(h.adjustments || []).map((a) => `<tr><td style="font-size:12px">${esc(formatDateTimeVi(a.at))}</td><td>${esc(a.user)}</td><td>${esc(a.detail)}</td></tr>`).join('') || '<tr><td colspan="3" class="c">Không có điều chỉnh thủ công</td></tr>'}</tbody>
            </table>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:12px"><button class="btn btn-outline" id="m-cancel">Đóng</button></div>
        `,
          (box, close) => {
            box.querySelector('#m-cancel').onclick = close;
          }
        );
      };
    });

    main.querySelectorAll('.s7-hist-clone').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('clone_exam')) return;
        const h = smartMeta.examHistory.find((x) => x.id === btn.dataset.hid);
        if (!h) return;
        smartExam = cloneHistoryToNewExam(h, bridge.getAppMeta());
        ocrPreviewUrl = null;
        smartStep = 2;
        logAndSave('Sao chép kỳ thi mới từ hồ sơ', h.examInfo?.examName || '');
        render();
        toast('Đã sao chép sang kỳ thi mới (lịch thi & phân công đã đặt lại trống, hồ sơ cũ vẫn giữ nguyên!).');
      };
    });

    main.querySelectorAll('.s7-hist-del').forEach((btn) => {
      btn.onclick = () => {
        if (!requirePerm('delete_history')) return;
        smartMeta.examHistory = smartMeta.examHistory.filter((x) => x.id !== btn.dataset.hid);
        logAndSave('Xoá hồ sơ lịch sử', btn.dataset.hid);
        render();
      };
    });

    document.getElementById('s7-log-filter').oninput = (e) => {
      logFilter = e.target.value;
      render();
    };

    document.getElementById('s7-prev').onclick = () => {
      smartStep = 6;
      render();
    };
  }

  return {
    render,
    goToStep: (stepNum) => {
      smartStep = Math.max(1, Math.min(7, Number(stepNum) || 1));
      render();
    },
    getStateBundle: () => ({ masterDb, smartMeta, smartExam }),
    restoreStateBundle: ({ masterDb: mDb, smartMeta: sMeta, smartExam: sExam }, skipRemoteSave = false) => {
      if (mDb && Array.isArray(mDb.teachers)) masterDb = mDb;
      if (sMeta && typeof sMeta === 'object') smartMeta = sMeta;
      if (sExam && typeof sExam === 'object') smartExam = sExam;
      persistAll(skipRemoteSave);
      render();
    },
    syncMasterFromClassic: (teachers) => {
      if (!Array.isArray(teachers) || teachers.length === 0 || masterDb.teachers.length > 0) return;
      const res = mergeMasterRoster(masterDb, teachers, 'upsert');
      masterDb = res.db;
      saveMasterDb(masterDb);
    },
    getRoleLabel: () => ROLES[smartMeta.auth?.role || 'admin']?.short || 'Admin',
    cycleQuickRole: () => {
      const order = ['admin', 'manager', 'viewer'];
      const cur = smartMeta.auth?.role || 'admin';
      const nxt = order[(order.indexOf(cur) + 1) % order.length];
      if (nxt === 'admin' && smartMeta.auth?.adminPin) {
        const entered = window.prompt('Nhập mã PIN Quản trị viên:');
        if (entered !== smartMeta.auth.adminPin) {
          toast('Sai mã PIN Admin.', 'err');
          return;
        }
      }
      smartMeta.auth.role = nxt;
      smartMeta.auth.userName = ROLES[nxt].label;
      logAndSave('Đổi nhanh vai trò', ROLES[nxt].label);
      render();
      toast(`Vai trò hiện tại: ${ROLES[nxt].label}`);
    },
    resetCurrentExamOnly: () => {
      smartExam = createEmptySmartExam(bridge.getAppMeta());
      ocrPreviewUrl = null;
      logAndSave('Làm mới kỳ thi hiện tại', `Giữ nguyên ${masterDb.teachers.length} GV gốc`);
      render();
    },
    mergeWithServerBundle: (serverBundle) => {
      const serverTeachers = serverBundle?.masterDb?.teachers || [];
      const merged = mergeMasterRoster(
        { teachers: deepClone(serverTeachers), nextCodeNum: serverBundle?.masterDb?.nextCodeNum || 1, updatedAt: new Date().toISOString() },
        masterDb.teachers,
        'upsert'
      );
      masterDb = merged.db;
      if (serverBundle?.smartMeta && typeof serverBundle.smartMeta === 'object') {
        smartMeta = {
          ...serverBundle.smartMeta,
          activityLog: [...(smartMeta.activityLog || []), ...(serverBundle.smartMeta.activityLog || [])].slice(0, 200),
        };
      }
      persistAll(true);
      render();
      return masterDb.teachers.length;
    },
    loadDemoIntoSmart: (demoState) => {
      const c = demoState?.councils?.[0];
      if (!c) return;
      const incoming = (c.teachers || []).map((t) => ({
        ho: t.ho,
        ten: t.ten,
        subject: t.subject,
        role: t.defaultDuty === 'VP' ? 'VP' : t.defaultDuty === 'GS' ? 'GS' : 'GT',
        category: t.defaultDuty === 'VP' ? 'Nhân viên' : 'Biên chế',
        healthLimited: Boolean(t.healthLimited),
        allowedRoomNames: t.allowedRooms || [],
        note: t.note || '',
      }));
      const res = mergeMasterRoster({ teachers: [], nextCodeNum: 1, updatedAt: new Date().toISOString() }, incoming, 'upsert');
      masterDb = res.db;
      smartExam = createEmptySmartExam(bridge.getAppMeta());
      smartExam.examInfo.examName = 'Kỳ kiểm tra cuối học kỳ 1 (Mẫu)';
      smartExam.examInfo.schoolYear = '2026 - 2027';
      const excluded = bridge.getAppMeta().excludedRoomNumbers ?? '13';
      smartExam.shifts = [
        {
          id: nextId('sh'),
          date: '14/12/2026',
          weekday: 'Thứ Hai',
          periodOfDay: 'Sáng',
          subject: 'Ngữ văn',
          grade: 'Khối 12',
          startTime: '07:30',
          endTime: '09:00',
          roomCount: 10,
          roomList: expandRoomListFromCount(10, excluded),
          confirmed: true,
        },
        {
          id: nextId('sh'),
          date: '15/12/2026',
          weekday: 'Thứ Ba',
          periodOfDay: 'Chiều',
          subject: 'Toán',
          grade: 'Khối 12',
          startTime: '13:30',
          endTime: '15:00',
          roomCount: 10,
          roomList: expandRoomListFromCount(10, excluded),
          confirmed: true,
        },
      ];
      smartExam.shiftsConfirmed = true;
      smartExam.confirmedAt = new Date().toISOString();
      smartExam.filterResult = runSmartFilter(smartExam.shifts, masterDb.teachers, null, null, smartExam.filterConfig, null, null);
      smartExam.assignment = proposeSmartAssignment(smartExam.shifts, smartExam.filterResult, masterDb.teachers, smartExam.filterConfig, 1001);
      smartStep = 6;
      step6SubTab = 'official5';
      logAndSave('Tải dữ liệu mẫu tổng hợp', `${masterDb.teachers.length} GV · 2 ca thi · 10 phòng`);
      render();
    },
  };
}
