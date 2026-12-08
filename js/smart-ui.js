// js/smart-ui.js
// Interactive UI controller for Smart Invigilator Allocation (7 integrated steps covering Sections 1-10).

import { nextId } from './importers.js';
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
import { formatFullName, normalizeViName, stripAccentsUpper } from './subjects.js';

const SMART_STEPS = [
  { id: 1, num: '1', label: 'DS Giáo viên gốc' },
  { id: 2, num: '2', label: 'Hội đồng & Tiêu đề' },
  { id: 3, num: '3', label: 'Lịch thi OCR & Xác nhận' },
  { id: 4, num: '4', label: 'Ma trận & Lọc 3 nhóm' },
  { id: 5, num: '5', label: 'Phân công & Chốt' },
  { id: 6, num: '6', label: 'Dashboard & Báo cáo' },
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
  let tSortBy = 'code';

  let activeFilterShiftId = null;
  let activeFilterGroupTab = 'eligible'; // 'g1' | 'g2' | 'g3' | 'eligible' | 'ineligible'
  let activeAssignShiftId = null;
  let showMatrixEditor = false;
  let ocrPreviewUrl = null;
  let ocrStatusText = '';
  let ocrProgressPct = 0;
  let selectedReportId = 'full_exam';
  let logFilter = '';
  let teacherLookupQuery = '';
  let _searchDebounce = null;
  let remoteWasmerUrl = '';
  let remoteWasmerToken = '';
  try {
    const savedSyncCfg = JSON.parse(localStorage.getItem('xep_giam_thi_wasmer_sync_cfg') || '{}');
    remoteWasmerUrl = savedSyncCfg.url || '';
    remoteWasmerToken = savedSyncCfg.token || '';
  } catch {
    // ignore
  }

  const esc = bridge.esc;
  const toast = bridge.toast;
  const openModal = bridge.openModal;
  const closeModal = bridge.closeModal;
  const downloadBlob = bridge.downloadBlob;

  function persistAll(skipRemote = false) {
    saveMasterDb(masterDb);
    saveSmartMeta(smartMeta);
    saveSmartExam(smartExam);
    bridge.onMasterTeachersUpdated(masterDb.teachers);
    if (!skipRemote && bridge.onSmartStateMutated) {
      bridge.onSmartStateMutated();
    }
  }

  function logAndSave(action, detail = '') {
    appendActivityLog(smartMeta, action, detail);
    persistAll();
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
    persistAll();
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
  // S1: QUẢN LÝ GIÁO VIÊN – DỮ LIỆU GỐC
  // ==========================================================================
  function getFilteredMasterTeachers() {
    const q = normalizeViName(teacherSearch);
    const list = masterDb.teachers.filter((t) => {
      if (fSubject !== 'ALL' && t.subject !== fSubject) return false;
      if (fRole !== 'ALL' && t.role !== fRole) return false;
      if (fCategory !== 'ALL' && t.category !== fCategory) return false;
      if (fHealth === 'WEAK' && !t.healthLimited) return false;
      if (fHealth === 'NORMAL' && t.healthLimited) return false;
      if (fPrioRoom === 'HAS' && !(t.allowedRoomNames && t.allowedRoomNames.length > 0)) return false;
      if (fPrioRoom === 'NONE' && t.allowedRoomNames && t.allowedRoomNames.length > 0) return false;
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
      return `<tr><td colspan="10" class="c" style="padding:24px;color:#64748b">Không có giáo viên nào khớp bộ lọc. Hãy tải file <code>Mau_Danh_Sach_Giao_Vien_Toan_Truong.xlsx</code> hoặc bấm <strong>+ Thêm Giáo viên</strong>.</td></tr>`;
    }
    return list
      .map(
        (t, idx) => `
      <tr>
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
    `
      )
      .join('');
  }

  function bindMasterTableEvents(tbody, canEdit) {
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
            <div class="kpi-sub">Lưu bền vững nhiều kỳ thi</div>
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
          <select id="s1-sort">
            <option value="code" ${tSortBy === 'code' ? 'selected' : ''}>Sắp xếp: Mã GV</option>
            <option value="ten" ${tSortBy === 'ten' ? 'selected' : ''}>Sắp xếp: Tên A–Z</option>
            <option value="subject" ${tSortBy === 'subject' ? 'selected' : ''}>Sắp xếp: Môn dạy</option>
            <option value="category" ${tSortBy === 'category' ? 'selected' : ''}>Sắp xếp: Phân loại</option>
          </select>
        </div>

        <div style="font-size:12.5px;color:#475569;margin-bottom:8px">
          Đang hiển thị <strong id="s1-shown-cnt">${list.length}</strong> / ${masterDb.teachers.length} giáo viên
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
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

    const refreshTableInPlace = () => {
      const nextList = getFilteredMasterTeachers();
      const tb = document.getElementById('s1-tbody');
      const cntEl = document.getElementById('s1-shown-cnt');
      if (cntEl) cntEl.textContent = String(nextList.length);
      if (tb) {
        tb.innerHTML = renderMasterTeacherRowsHtml(nextList, canEdit);
        bindMasterTableEvents(tb, canEdit);
      }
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
            const res = mergeMasterRoster(masterDb, parsed.rows, strategy);
            masterDb = res.db;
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
        smartExam.examInfo[inp.dataset.k] = inp.value;
        if (['orgLine1', 'orgLine2', 'orgLine3'].includes(inp.dataset.k)) {
          bridge.syncOrgHeaderFromSmart(smartExam.examInfo);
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
  }

  function renderStep3(main) {
    const canEdit = canPerform(smartMeta, 'edit_schedule', smartExam);
    const imp = smartExam.scheduleImport || {};
    const shifts = smartExam.shifts || [];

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
          <span style="font-size:12.5px;color:#475569">Phòng loại trừ mặc định đang cấu hình: <code>${esc(bridge.getAppMeta().excludedRoomNumbers ?? '13')}</code></span>
          <button class="btn btn-success" id="s3-confirm-shifts" ${!canEdit || shifts.length === 0 ? 'disabled' : ''}>
            ✅ Xác nhận Lịch thi chính thức (${shifts.length} ca)
          </button>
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
    const matchRes = smartExam.matrixData
      ? matchMatrixToMaster(smartExam.matrixData, masterDb.teachers, smartExam.manualMatchOverrides)
      : null;
    const leaveMatchRes = smartExam.leaveData
      ? matchMatrixToMaster(smartExam.leaveData, masterDb.teachers, smartExam.leaveMatchOverrides || {})
      : null;
    const fRes = smartExam.filterResult;
    const confirmedShifts = smartExam.shifts.filter((s) => s.confirmed);
    if (!activeFilterShiftId || !confirmedShifts.some((s) => s.id === activeFilterShiftId)) {
      activeFilterShiftId = confirmedShifts[0]?.id || null;
    }

    main.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Bước 4: Quản lý Mẫu Ma trận 18 Ca &amp; Lọc Giám thị Thông minh</h2>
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
          <div class="dropzone-title">📥 Upload file <code>Phan_Cong_Ca_Gac_Thi_HK1.xlsx</code> (Sheet <code>Ma trận GV x 18 Ca</code>) hoặc CSV</div>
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
              <div class="kpi-card ok"><div class="kpi-label">Khớp chính xác GV gốc</div><div class="kpi-val">${matchRes.stats.matchedCount} / ${matchRes.stats.totalMatrixRows}</div></div>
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
          <button class="btn btn-primary" id="s4-run-filter" ${canEdit && masterDb.teachers.length > 0 ? '' : 'disabled'}>⚡ Chạy Lọc Giám thị Thông minh</button>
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
      smartExam.matrixData = createCustomMatrixData(['T2', 'T3', 'T4', 'T5', 'T6', 'T7'], ['Sáng', 'Chiều', 'Tối'], masterDb.teachers, `Ma trận ${smartExam.examInfo.examName || 'mới'}`);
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
        saveSmartExam(smartExam);
        if (bridge.onSmartStateMutated) bridge.onSmartStateMutated();
      };
    });

    document.getElementById('s4-run-filter').onclick = () => {
      if (!requirePerm('run_filter')) return;
      const mRes = smartExam.matrixData
        ? matchMatrixToMaster(smartExam.matrixData, masterDb.teachers, smartExam.manualMatchOverrides)
        : null;
      const lvRes = smartExam.leaveData
        ? matchMatrixToMaster(smartExam.leaveData, masterDb.teachers, smartExam.leaveMatchOverrides || {})
        : null;
      smartExam.filterResult = runSmartFilter(
        smartExam.shifts,
        masterDb.teachers,
        smartExam.matrixData,
        mRes,
        smartExam.filterConfig,
        smartExam.leaveData,
        lvRes
      );
      logAndSave('Chạy Lọc Giám thị Thông minh', `${smartExam.filterResult.shiftCount} ca · thiếu ${smartExam.filterResult.totalShortage}`);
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
      const mRes = matchMatrixToMaster(mx, masterDb.teachers, {});
      logAndSave(
        'Nhập Ma trận ca gác thi',
        `File ${file.name}: ${mx.rows.length} dòng × ${mx.columns.length} ca · Khớp ${mRes.stats.matchedCount}/${mx.rows.length}, Chưa khớp ${mRes.stats.unmatchedCount}`
      );
      render();
      if (mRes.stats.unmatchedCount > 0 || mRes.stats.ambiguousCount > 0) {
        toast(
          `Đã nạp ma trận (${mx.rows.length} dòng). Có ${mRes.stats.unmatchedCount} chưa khớp & ${mRes.stats.ambiguousCount} trùng tên cần kiểm tra!`,
          'warn'
        );
      } else {
        toast(`Đã nạp ma trận "${file.name}" — đối chiếu khớp 100% (${mRes.stats.matchedCount}/${mx.rows.length} GV)!`, 'ok');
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
      const mRes = matchMatrixToMaster(lv, masterDb.teachers, {});
      logAndSave(
        'Nhập DS GV nghỉ coi thi',
        `File ${file.name}: ${lv.rows.length} GV × ${lv.columns.length} ca · Khớp ${mRes.stats.matchedCount}/${lv.rows.length}`
      );
      render();
      if (mRes.stats.unmatchedCount > 0 || mRes.stats.ambiguousCount > 0) {
        toast(`Đã nạp DS nghỉ (${lv.rows.length} GV). Có ${mRes.stats.unmatchedCount + mRes.stats.ambiguousCount} dòng cần kiểm tra khớp tên.`, 'warn');
      } else {
        toast(`Đã nạp & đối chiếu khớp 100% (${mRes.stats.matchedCount}/${lv.rows.length} GV nghỉ coi thi)! Bấm "Chạy Lọc" để áp dụng.`, 'ok');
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

    const audit = smartExam.assignment
      ? auditSmartAssignment(smartExam.shifts, smartExam.assignment, smartExam.filterResult, masterDb.teachers, smartExam.filterConfig)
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
            <p class="card-desc">Đề xuất xếp giám thị đủ ĐK vào phòng (ưu tiên sức khoẻ yếu đúng phòng, cân bằng ca), cho phép điều chỉnh &amp; lưu nhiều phương án trước khi chốt.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm btn-primary" id="s5-propose" ${canEdit ? '' : 'disabled'}>⚡ Đề xuất tự động</button>
            <button class="btn btn-sm btn-outline" id="s5-save-draft" ${canEdit && smartExam.assignment ? '' : 'disabled'}>💾 Lưu nháp</button>
            <button class="btn btn-sm btn-outline" id="s5-save-plan" ${canEdit && smartExam.assignment ? '' : 'disabled'}>📑 Lưu thành Phương án</button>
            <button class="btn btn-sm btn-success" id="s5-finalize" ${canFinalize && smartExam.assignment ? '' : 'disabled'}>🔒 Chốt phân công chính thức</button>
            <button class="btn btn-sm btn-outline" id="s5-sync-classic" ${smartExam.assignment ? '' : 'disabled'}>🔄 Đồng bộ sang 5 Mẫu QĐ (1A/1B/2/3/4)</button>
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
      smartExam.assignment = proposeSmartAssignment(smartExam.shifts, smartExam.filterResult, masterDb.teachers, smartExam.filterConfig, Date.now() & 0xffff);
      logAndSave('Đề xuất phân công tự động', `${confirmedShifts.length} ca thi`);
      render();
      toast('Đã tạo đề xuất phân công từ danh sách giám thị đủ điều kiện.');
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
            const curAudit = auditSmartAssignment(smartExam.shifts, smartExam.assignment, smartExam.filterResult, masterDb.teachers, smartExam.filterConfig);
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

    document.getElementById('s5-sync-classic').onclick = () => {
      bridge.syncSmartToClassicCouncil(smartExam, masterDb);
      logAndSave('Đồng bộ sang 5 Mẫu QĐ (1A/1B/2/3/4)', smartExam.examInfo.examName);
    };

    // Shift assignment row event bindings
    main.querySelectorAll('.s5-shift-tab').forEach((b) => {
      b.onclick = () => {
        activeAssignShiftId = b.dataset.sid;
        render();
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
    if (blocks.length === 0) {
      return `<div class="alert-box ok" style="margin-top:10px">✅ <strong>Kiểm tra 7 quy tắc hợp lệ đạt 100%:</strong> Không trùng ca, không 2 phòng/ca, 100% đủ ĐK lọc, đúng phòng sức khoẻ yếu, đủ GT theo quy định.</div>`;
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

    const flatRows = [];
    roomList.forEach((rmName) => {
      const slots = sAssign.rooms?.[rmName] || [];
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
                      <div style="display:flex;gap:4px;justify-content:center">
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
  // S6: DASHBOARD THỐNG KÊ & XUẤT 8 BÁO CÁO (EXCEL + IN/PDF)
  // ==========================================================================
  function renderStep6(main) {
    const audit = auditSmartAssignment(smartExam.shifts, smartExam.assignment, smartExam.filterResult, masterDb.teachers, smartExam.filterConfig);
    const k = audit.kpis;
    const catMax = Math.max(1, audit.categoryShiftCounts.VP_NV, audit.categoryShiftCounts.BC, audit.categoryShiftCounts.TG);
    const topWorkload = audit.workloadList.slice(0, 15);
    const maxTeacherShifts = Math.max(1, ...topWorkload.map((w) => w.totalShifts));
    const previewHtml = renderSmartReportPrintHtml(selectedReportId, smartExam, masterDb.teachers);

    const lookupQ = normalizeViName(teacherLookupQuery);
    const lookupMatches = lookupQ
      ? audit.workloadList.filter((w) => normalizeViName(`${w.teacher.code} ${formatFullName(w.teacher.ho, w.teacher.ten)}`).includes(lookupQ)).slice(0, 8)
      : [];

    main.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Bước 6: Dashboard Thống kê &amp; Kiểm soát Phân công</h2>
            <p class="card-desc">Tổng quan nhân sự, số ca, biểu đồ phân bổ &amp; tra cứu nhanh lịch trực từng giáo viên.</p>
          </div>
          <button class="btn btn-sm btn-outline" id="s6-sync-classic" ${smartExam.assignment ? '' : 'disabled'}>🔄 Đồng bộ sang 5 Mẫu QĐ (1A/1B/2/3/4)</button>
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

        <div class="grid-2" style="margin-top:12px">
          <div class="chart-card">
            <h4 style="margin:0 0 10px">📊 Biểu đồ lượt trực theo Phân loại GV</h4>
            ${[
              ['Nhóm 1: VP + Nhân viên', audit.categoryShiftCounts.VP_NV || 0, '#d97706'],
              ['Nhóm 2: Biên chế', audit.categoryShiftCounts.BC || 0, '#15803d'],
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

        <div style="margin-top:14px">
          <label style="font-weight:700;font-size:13px;display:block;margin-bottom:6px">🔎 Tra cứu nhanh lịch trực của từng Giáo viên:</label>
          <input type="text" id="s6-lookup" value="${esc(teacherLookupQuery)}" placeholder="Gõ tên hoặc mã GV để xem lịch trực toàn kỳ..." style="max-width:380px" />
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

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Xuất 8 Biểu mẫu &amp; Báo cáo Hành chính (Excel .xlsx / PDF / In A4)</h2>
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

        <div class="preview-viewport">${previewHtml}</div>
      </div>

      <div class="step-footer">
        <button class="btn btn-outline" id="s6-prev">← Bước 5: Phân công &amp; Chốt</button>
        <button class="btn btn-primary" id="s6-next">Tiếp theo: Bước 7 — Lịch sử &amp; Phân quyền →</button>
      </div>
    `;

    document.getElementById('s6-sync-classic').onclick = () => {
      bridge.syncSmartToClassicCouncil(smartExam, masterDb);
      logAndSave('Đồng bộ sang 5 Mẫu QĐ', smartExam.examInfo.examName);
    };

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

    main.querySelectorAll('.s6-prev-btn').forEach((b) => {
      b.onclick = () => {
        selectedReportId = b.dataset.rid;
        render();
      };
    });
    main.querySelectorAll('.s6-dl-btn').forEach((b) => {
      b.onclick = async () => {
        const rid = b.dataset.rid;
        const bytes = await buildSingleSmartReportXlsx(rid, smartExam, masterDb.teachers);
        downloadBlob(bytes, `BaoCao_${rid}.xlsx`);
        logAndSave('Xuất báo cáo Excel', rid);
        toast(`Đã xuất file Excel: BaoCao_${rid}.xlsx`);
      };
    });

    document.getElementById('s6-dl-zip').onclick = async () => {
      const zipBytes = await buildSmartReportsZip(smartExam, masterDb.teachers);
      downloadBlob(zipBytes, 'Tron_Bo_8_Bao_Cao_Smart.zip', 'application/zip');
      logAndSave('Xuất trọn bộ 8 báo cáo .zip', smartExam.examInfo.examName);
      toast('Đã tải trọn bộ 8 báo cáo Excel (.zip)!');
    };

    document.getElementById('s6-print').onclick = () => {
      const def = SMART_REPORT_DEFS.find((d) => d.id === selectedReportId) || SMART_REPORT_DEFS[0];
      document.getElementById('dynamic-print-page').textContent = `@page { size: A4 ${def.orient}; margin: 9mm; }`;
      document.getElementById('print-root').innerHTML = previewHtml;
      window.print();
    };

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

    const dbStatus = bridge.dbClient ? bridge.dbClient.getStatus() : { online: false };
    const dbCounts = dbStatus.counts || {};
    const tableDefs = [
      ['teachers', 'Giáo viên gốc'],
      ['exams', 'Kỳ thi'],
      ['exam_shifts', 'Ca thi'],
      ['shift_assignments', 'Phân công ca'],
      ['council_templates', 'Mẫu Hội đồng'],
      ['matrix_templates', 'Mẫu Ma trận'],
      ['assignment_plans', 'Phương án'],
      ['assignment_adjustments', 'Điều chỉnh'],
      ['exam_history', 'Hồ sơ Lịch sử'],
      ['activity_logs', 'Nhật ký'],
      ['app_settings', 'Cấu hình'],
      ['sync_metadata', 'Lịch sử đồng bộ'],
    ];

    main.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">🗄️ Quản trị Cơ sở dữ liệu (12 Bảng chuẩn hoá — SQLite + MySQL Wasmer)</h2>
            <p class="card-desc">
              Chế độ hiện tại: <strong>${esc(dbStatus.badgeText || '💾 Trình duyệt')}</strong>
              ${dbStatus.sqlitePath ? ` · File SQLite: <code>${esc(dbStatus.sqlitePath)}</code>` : ''}
              ${dbStatus.lastSavedAt ? ` · Lưu DB gần nhất: ${esc(formatDateTimeVi(dbStatus.lastSavedAt))}` : ''}
            </p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm btn-outline" id="s7-db-refresh" ${dbStatus.online ? '' : 'disabled'}>🔄 Làm mới DB</button>
            <button class="btn btn-sm btn-success" id="s7-db-dl-sqlite" ${dbStatus.online ? '' : 'disabled'}>⬇ Tải file SQLite (.db)</button>
            <button class="btn btn-sm btn-outline" id="s7-db-dump-mysql" ${dbStatus.online ? '' : 'disabled'}>⬇ Xuất SQL (MySQL)</button>
            <button class="btn btn-sm btn-outline" id="s7-db-dump-sqlite" ${dbStatus.online ? '' : 'disabled'}>⬇ Xuất SQL (SQLite)</button>
          </div>
        </div>

        ${
          !dbStatus.online
            ? `<div class="alert-box warn">⚠️ Ứng dụng đang mở ở chế độ web tĩnh (chỉ dùng <code>localStorage</code> trình duyệt). Để bật SQLite &amp; MySQL thật, hãy chạy <code>python3 server.py</code> (hoặc nhấp đúp <code>chay_ung_dung.command</code>) hay deploy lên <strong>Wasmer Edge</strong> kèm MySQL.</div>`
            : `
              <div class="kpi-grid">
                ${tableDefs
                  .map(
                    ([tbl, lbl]) => `
                  <div class="kpi-card">
                    <div class="kpi-label">${esc(lbl)} (<code>${esc(tbl)}</code>)</div>
                    <div class="kpi-val">${dbCounts[tbl] ?? 0}</div>
                  </div>
                `
                  )
                  .join('')}
              </div>

              <div class="grid-2" style="margin-top:12px">
                <div class="chart-card">
                  <h4 style="margin:0 0 8px">🔄 Đồng bộ Trực tiếp SQLite ↔ MySQL (khi chạy Dual Mode / Wasmer)</h4>
                  <p style="font-size:12.5px;color:#475569;margin:0 0 10px">
                    Trạng thái MySQL env: ${dbStatus.hasMysqlEnv ? '<span class="badge badge-green">Đã cấu hình DB_HOST/DB_NAME</span>' : '<span class="badge badge-gray">Chưa cấu hình DB_HOST trên máy này</span>'}
                  </p>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <button class="btn btn-xs btn-primary s7-direct-sync" data-dir="bidirectional" ${dbStatus.hasMysqlEnv ? '' : 'disabled'}>🔄 Đồng bộ 2 chiều</button>
                    <button class="btn btn-xs btn-outline s7-direct-sync" data-dir="push_to_mysql" ${dbStatus.hasMysqlEnv ? '' : 'disabled'}>⬆️ SQLite → MySQL</button>
                    <button class="btn btn-xs btn-outline s7-direct-sync" data-dir="pull_to_sqlite" ${dbStatus.hasMysqlEnv ? '' : 'disabled'}>⬇️ MySQL → SQLite</button>
                  </div>
                </div>

                <div class="chart-card">
                  <h4 style="margin:0 0 8px">☁️ Đồng bộ Máy trường (SQLite) ↔ Server Wasmer Edge (MySQL)</h4>
                  <div class="form-grid" style="margin-bottom:8px">
                    <div class="field"><label>URL Wasmer Edge (hoặc server khác)</label><input type="text" id="s7-wasmer-url" value="${esc(remoteWasmerUrl)}" placeholder="https://your-app.wasmer.app" /></div>
                    <div class="field"><label>SYNC_TOKEN (bảo mật nếu có đặt)</label><input type="password" id="s7-wasmer-token" value="${esc(remoteWasmerToken)}" placeholder="Để trống nếu không đặt token" /></div>
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <button class="btn btn-xs btn-primary s7-remote-sync" data-dir="bidirectional">🔄 Đồng bộ 2 chiều</button>
                    <button class="btn btn-xs btn-outline s7-remote-sync" data-dir="push">⬆️ Đẩy SQLite → Wasmer</button>
                    <button class="btn btn-xs btn-outline s7-remote-sync" data-dir="pull">⬇️ Kéo Wasmer → SQLite</button>
                  </div>
                </div>
              </div>
            `
        }
      </div>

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

    if (bridge.dbClient && dbStatus.online) {
      document.getElementById('s7-db-refresh').onclick = async () => {
        try {
          await bridge.dbClient.refreshStats();
          render();
          toast('Đã cập nhật số liệu mới nhất từ Database.');
        } catch (err) {
          toast(err.message || 'Lỗi tải thống kê DB.', 'err');
        }
      };

      document.getElementById('s7-db-dl-sqlite').onclick = () => {
        window.open(bridge.dbClient.getDownloadSqliteUrl(), '_blank');
      };
      document.getElementById('s7-db-dump-mysql').onclick = () => {
        window.open(bridge.dbClient.getDumpSqlUrl('mysql'), '_blank');
      };
      document.getElementById('s7-db-dump-sqlite').onclick = () => {
        window.open(bridge.dbClient.getDumpSqlUrl('sqlite'), '_blank');
      };

      main.querySelectorAll('.s7-direct-sync').forEach((btn) => {
        btn.onclick = async () => {
          try {
            const res = await bridge.dbClient.syncDirect(btn.dataset.dir);
            logAndSave('Đồng bộ SQLite ↔ MySQL', btn.dataset.dir);
            render();
            toast(`Đã đồng bộ xong (${btn.dataset.dir}): ${JSON.stringify(res.summary?.mysqlTotalRows ?? '')}`);
          } catch (err) {
            toast(err.message || 'Lỗi đồng bộ trực tiếp.', 'err');
          }
        };
      });

      const saveWasmerCfg = () => {
        remoteWasmerUrl = document.getElementById('s7-wasmer-url').value.trim();
        remoteWasmerToken = document.getElementById('s7-wasmer-token').value;
        try {
          localStorage.setItem('xep_giam_thi_wasmer_sync_cfg', JSON.stringify({ url: remoteWasmerUrl, token: remoteWasmerToken }));
        } catch {
          // ignore
        }
      };
      document.getElementById('s7-wasmer-url').onchange = saveWasmerCfg;
      document.getElementById('s7-wasmer-token').onchange = saveWasmerCfg;

      main.querySelectorAll('.s7-remote-sync').forEach((btn) => {
        btn.onclick = async () => {
          saveWasmerCfg();
          if (!remoteWasmerUrl) {
            toast('Vui lòng nhập URL ứng dụng Wasmer Edge.', 'warn');
            return;
          }
          try {
            btn.disabled = true;
            const res = await bridge.dbClient.syncRemoteWasmer({
              remoteUrl: remoteWasmerUrl,
              syncToken: remoteWasmerToken,
              direction: btn.dataset.dir,
            });
            if (res.bundle && btn.dataset.dir !== 'push') {
              if (res.bundle.masterDb && Array.isArray(res.bundle.masterDb.teachers)) masterDb = res.bundle.masterDb;
              if (res.bundle.smartMeta) smartMeta = res.bundle.smartMeta;
              if (res.bundle.smartExam) smartExam = res.bundle.smartExam;
              persistAll(true);
            }
            logAndSave('Đồng bộ Wasmer Edge', `${btn.dataset.dir} → ${remoteWasmerUrl}`);
            render();
            toast('Đã đồng bộ thành công với Wasmer Edge!');
          } catch (err) {
            btn.disabled = false;
            toast(err.message || 'Lỗi đồng bộ với Wasmer.', 'err');
          }
        };
      });
    }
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
  };
}
