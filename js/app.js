// js/app.js
// Main UI controller, state management (localStorage + JSON backup), and 5-step workflow.

import {
  buildAllFilesZip,
  buildFile1A_AssignmentXlsx,
  buildFile1B_DecisionRosterXlsx,
  buildFile2_ExamPaperReceiptXlsx,
  buildFile3_PaperCollectionXlsx,
  buildFile4_AttendanceXlsx,
  getDocOrientation,
  getExportFilenames,
  renderPreviewHtml,
} from './exporters.js';
import {
  generateBlankTeacherTemplateXlsx,
  generateQuickRooms,
  importRoomsFromExcel,
  importRoomsFromPdf,
  importTeacherWorkbook,
  matchesRoomQuery,
  nextId,
  parseExcludedSpec,
  parseRoomsFromText,
} from './importers.js';
import { createSyntheticDemoState } from './sample-data.js';
import {
  auditSchedule,
  DEFAULT_RULES,
  getSessionActiveRooms,
  scheduleCouncil,
} from './scheduler.js';
import { createDbClient } from './db-client.js';
import {
  importLeaveScheduleXlsx,
  isTeacherOnLeaveForShift,
  matchMatrixToMaster,
  normalizePeriodOfDay,
} from './smart-filter.js';
import { createSmartController } from './smart-ui.js';
import {
  MASTER_DB_KEY,
  SMART_EXAM_KEY,
  SMART_META_KEY,
  buildFullSmartBackupPayload,
} from './store-smart.js';
import {
  compareRoomNames,
  formatFullName,
  parseExamSubjects,
  splitVietnameseName,
  stripAccentsUpper,
  subjectKeyToDisplay,
} from './subjects.js';

const STORAGE_KEY = 'xep_giam_thi_v1_state';

let state = null;
let appMode = 'smart'; // 'smart' | 'classic'
let smartCtrl = null;
const dbClient = createDbClient();
let currentStep = 1;
let teacherSearch = '';
let teacherSubjFilter = 'ALL';
let activeSessionTabId = null;
let scheduleSubTab = 'rooms'; // 'rooms' | 'teachers'
let swapSelection = null; // { sessionId, roomId, role }
let previewDocType = 'f1a';
let previewSessionFilter = null;
let seedCounter = 1001;
let selectedRoomIds = new Set();
let _saveTimer = null;
let _searchTimer = null;

// ============================================================================
// INITIALIZATION & PERSISTENCE
// ============================================================================
function createEmptyCouncil(name = 'Hội đồng mới') {
  const rooms = generateQuickRooms({
    prefix: 'P',
    from: 1,
    to: 10,
    exclude: '',
    extra: '',
    defaultCount: 28,
    groundFloorRange: '1-4',
  });
  const roomIds = rooms.map((r) => r.id);
  const sessions = [
    {
      id: nextId('buoi'),
      code: 'T1',
      weekday: 'THỨ NĂM',
      date: '17/12/2026',
      subject: 'NGỮ VĂN',
      duration: "90'",
      roomIds: [...roomIds],
    },
    {
      id: nextId('buoi'),
      code: 'T2',
      weekday: 'THỨ BẢY',
      date: '19/12/2026',
      subject: 'TOÁN',
      duration: "90'",
      roomIds: [...roomIds],
    },
  ];
  return {
    id: nextId('hd'),
    name,
    cohortTitle: 'KHỐI 12 - NĂM HỌC 2026 - 2027',
    examTitle: 'DANH SÁCH GIÁM THỊ COI THI CUỐI HỌC KỲ 1',
    schoolYear: '2026 - 2027',
    decisionText: '(đính kèm quyết định của Giám đốc TT.GDNN-GDTX Quận 12)',
    sessionTimeInfo: '* BUỔI SÁNG: (Bắt đầu từ: 7g00)',
    arrivalNote: '- Giám thị có mặt tại hội đồng thi lúc 6g45',
    teachers: [],
    rooms,
    sessions,
    dutyMatrix: {},
    pins: {},
    schedule: null,
  };
}

function createInitialEmptyState() {
  const council = createEmptyCouncil('Hội đồng 1');
  return {
    appMeta: {
      orgLine1: 'SỞ GIÁO DỤC & ĐÀO TẠO TP. HỒ CHÍ MINH',
      orgLine2: 'TRUNG TÂM GIÁO DỤC NGHỀ NGHIỆP',
      orgLine3: 'GIÁO DỤC THƯỜNG XUYÊN QUẬN 12',
      shortOrgName: 'TRUNG TÂM GDNN-GDTX QUẬN 12',
      extraPapersPerRoom: 0,
      excludedRoomNumbers: '13',
    },
    rules: { ...DEFAULT_RULES },
    masterTeachers: [],
    councils: [council],
    activeCouncilId: council.id,
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.councils) && parsed.councils.length > 0) {
        if (!parsed.rules) parsed.rules = { ...DEFAULT_RULES };
        if (!parsed.appMeta) parsed.appMeta = {};
        if (parsed.appMeta.excludedRoomNumbers === undefined) {
          parsed.appMeta.excludedRoomNumbers = '13';
        }
        // Migrate legacy single shortOrgName edit into orgLine2/orgLine3
        if (
          parsed.appMeta.shortOrgName &&
          parsed.appMeta.shortOrgName !== 'TRUNG TÂM GDNN-GDTX QUẬN 12' &&
          (parsed.appMeta.orgLine2 === undefined ||
            parsed.appMeta.orgLine2 === 'TRUNG TÂM GIÁO DỤC NGHỀ NGHIỆP')
        ) {
          parsed.appMeta.orgLine2 = parsed.appMeta.shortOrgName;
          parsed.appMeta.orgLine3 = '';
        }
        return parsed;
      }
    }
  } catch (e) {
    console.warn('Could not load saved state:', e);
  }
  const demo = createSyntheticDemoState();
  demo.rules = { ...DEFAULT_RULES };
  return demo;
}

function getCurrentFullBundle() {
  const b = smartCtrl ? smartCtrl.getStateBundle() : { masterDb: null, smartMeta: null, smartExam: null };
  return {
    classicState: state,
    masterDb: b.masterDb,
    smartMeta: b.smartMeta,
    smartExam: b.smartExam,
  };
}

function saveLocalOnly() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    console.warn('Could not persist state:', e);
  }
}

function flushSaveState() {
  if (_saveTimer) {
    clearTimeout(_saveTimer);
    _saveTimer = null;
  }
  saveLocalOnly();
  dbClient.flushKeepalive(getCurrentFullBundle);
}

function saveState(immediate = false, skipRemote = false) {
  if (immediate) {
    if (_saveTimer) {
      clearTimeout(_saveTimer);
      _saveTimer = null;
    }
    saveLocalOnly();
    if (!skipRemote) dbClient.flushKeepalive(getCurrentFullBundle);
    return;
  }
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    saveLocalOnly();
  }, 280);
  if (!skipRemote) {
    dbClient.scheduleSave(getCurrentFullBundle);
  }
}

function getActiveCouncil() {
  return (
    state.councils.find((c) => c.id === state.activeCouncilId) || state.councils[0]
  );
}

function toast(msg, kind = 'ok') {
  const host = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function downloadBlob(bytes, filename, mime = 'application/octet-stream') {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ============================================================================
// MODAL HELPERS
// ============================================================================
function openModal(html, onBind) {
  const backdrop = document.getElementById('modal-backdrop');
  const box = document.getElementById('modal-box');
  box.innerHTML = html;
  backdrop.classList.remove('hidden');
  if (onBind) onBind(box, closeModal);
}

function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
}

// ============================================================================
// RENDER SHELL
// ============================================================================
function render() {
  saveState();
  renderCouncilTabs();
  renderStepper();
  const council = getActiveCouncil();
  if (!council.sessions.some((s) => s.id === activeSessionTabId)) {
    activeSessionTabId = council.sessions[0]?.id || null;
  }

  const main = document.getElementById('main-content');
  const prevScrolls = Array.from(main.querySelectorAll('.table-wrap')).map((el) => el.scrollTop);

  if (currentStep === 1) renderStep1(main, council);
  else if (currentStep === 2) renderStep2(main, council);
  else if (currentStep === 3) renderStep3(main, council);
  else if (currentStep === 4) renderStep4(main, council);
  else if (currentStep === 5) renderStep5(main, council);

  if (prevScrolls.length > 0) {
    const newWraps = main.querySelectorAll('.table-wrap');
    newWraps.forEach((el, idx) => {
      if (prevScrolls[idx]) el.scrollTop = prevScrolls[idx];
    });
  }
}

function renderCouncilTabs() {
  const el = document.getElementById('council-tabs');
  el.innerHTML = state.councils
    .map(
      (c) => `
      <button class="council-tab ${c.id === state.activeCouncilId ? 'active' : ''}" data-cid="${esc(c.id)}">
        🏫 ${esc(c.name)} (${c.teachers.length} GV · ${c.rooms.length} phòng)
      </button>
    `
    )
    .join('');
  el.querySelectorAll('.council-tab').forEach((btn) => {
    btn.onclick = () => {
      state.activeCouncilId = btn.dataset.cid;
      activeSessionTabId = null;
      previewSessionFilter = null;
      swapSelection = null;
      selectedRoomIds.clear();
      render();
    };
  });
}

function renderStepper() {
  document.querySelectorAll('#stepper .step-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.step) === currentStep);
  });
}

// ============================================================================
// STEP 1: THÔNG TIN KỲ THI & DANH SÁCH GIÁO VIÊN
// ============================================================================
function getFilteredTeachers(council) {
  return council.teachers.filter((t) => {
    if (teacherSubjFilter !== 'ALL' && t.subject !== teacherSubjFilter) return false;
    if (teacherSearch.trim()) {
      const q = stripAccentsUpper(teacherSearch);
      const hay = stripAccentsUpper(`${t.ho} ${t.ten} ${t.subject} ${t.note}`);
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderTeacherRowsHtml(council, filteredTeachers) {
  if (filteredTeachers.length === 0) {
    return `<tr><td colspan="8" class="c" style="padding:20px;color:#64748b">Chưa có giáo viên nào. Hãy tải file Excel hoặc bấm "+ Thêm Giáo viên".</td></tr>`;
  }
  const roomNameMap = new Map(council.rooms.map((r) => [r.id, r.name]));
  return filteredTeachers
    .map((t, idx) => {
      const allowedLabels = (t.allowedRooms || [])
        .map((rid) => roomNameMap.get(rid))
        .filter(Boolean);
      return `<tr>
        <td class="c">${idx + 1}</td>
        <td><input type="text" class="gv-edit" data-id="${t.id}" data-field="ho" value="${esc(t.ho)}" /></td>
        <td><input type="text" class="gv-edit" data-id="${t.id}" data-field="ten" value="${esc(t.ten)}" style="font-weight:700" /></td>
        <td><input type="text" class="gv-edit" data-id="${t.id}" data-field="subject" value="${esc(t.subject)}" /></td>
        <td class="c">
          <label style="cursor:pointer;display:inline-flex;align-items:center;gap:4px">
            <input type="checkbox" class="gv-health-toggle" data-id="${t.id}" ${t.healthLimited ? 'checked' : ''} />
            ${t.healthLimited ? '<span class="badge badge-danger">❤️ Yếu</span>' : '<span class="badge badge-gray">Bình thường</span>'}
          </label>
        </td>
        <td>
          ${
            t.healthLimited
              ? `<button class="btn btn-xs btn-outline btn-pick-rooms" data-id="${t.id}">
                  ${allowedLabels.length ? `📍 ${esc(allowedLabels.join(', '))}` : '📍 Chọn phòng ưu tiên'}
                </button>`
              : '<span style="color:#94a3b8;font-size:12px">—</span>'
          }
        </td>
        <td><input type="text" class="gv-edit" data-id="${t.id}" data-field="note" value="${esc(t.note || '')}" placeholder="Ghi chú..." /></td>
        <td class="c">
          <button class="btn btn-xs btn-ghost-danger btn-del-gv" data-id="${t.id}">Xoá</button>
        </td>
      </tr>`;
    })
    .join('');
}

function bindTeacherRowEvents(tbody, council) {
  tbody.querySelectorAll('.gv-edit').forEach((inp) => {
    inp.onchange = () => {
      const t = council.teachers.find((x) => x.id === inp.dataset.id);
      if (!t) return;
      const val = inp.value.trim();
      t[inp.dataset.field] = inp.dataset.field === 'ten' ? val.toUpperCase() : val;
      saveState();
    };
  });

  tbody.querySelectorAll('.gv-health-toggle').forEach((chk) => {
    chk.onchange = () => {
      const t = council.teachers.find((x) => x.id === chk.dataset.id);
      if (!t) return;
      t.healthLimited = chk.checked;
      if (t.healthLimited && (!t.allowedRooms || t.allowedRooms.length === 0)) {
        t.allowedRooms = council.rooms.filter((r) => r.zone === 'Tầng trệt').map((r) => r.id);
      }
      render();
    };
  });

  tbody.querySelectorAll('.btn-pick-rooms').forEach((btn) => {
    btn.onclick = () => {
      const t = council.teachers.find((x) => x.id === btn.dataset.id);
      if (t) openPickAllowedRoomsModal(council, t);
    };
  });

  tbody.querySelectorAll('.btn-del-gv').forEach((btn) => {
    btn.onclick = () => {
      council.teachers = council.teachers.filter((x) => x.id !== btn.dataset.id);
      delete council.dutyMatrix[btn.dataset.id];
      render();
    };
  });
}

function syncShortOrgName() {
  const l2 = String(state.appMeta.orgLine2 ?? '').trim();
  const l3 = String(state.appMeta.orgLine3 ?? '').trim();
  state.appMeta.shortOrgName = [l2, l3].filter(Boolean).join(' - ');
}

function renderStep1(main, council) {
  const subjectsSet = Array.from(new Set(council.teachers.map((t) => t.subject).filter(Boolean))).sort((a, b) =>
    a.localeCompare(b, 'vi')
  );

  const filteredTeachers = getFilteredTeachers(council);
  const weakCount = council.teachers.filter((t) => t.healthLimited).length;

  const orgLine1Val =
    state.appMeta.orgLine1 !== undefined
      ? state.appMeta.orgLine1
      : 'SỞ GIÁO DỤC & ĐÀO TẠO TP. HỒ CHÍ MINH';
  const orgLine2Val =
    state.appMeta.orgLine2 !== undefined
      ? state.appMeta.orgLine2
      : state.appMeta.shortOrgName || 'TRUNG TÂM GIÁO DỤC NGHỀ NGHIỆP';
  const orgLine3Val =
    state.appMeta.orgLine3 !== undefined
      ? state.appMeta.orgLine3
      : 'GIÁO DỤC THƯỜNG XUYÊN QUẬN 12';

  main.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">1. Thông tin Hội đồng thi &amp; Tiêu đề biểu mẫu</h2>
          <p class="card-desc">Thông tin này sẽ hiển thị đồng bộ trên tất cả các bộ file đầu ra (bao gồm cả File 1A và File 1B).</p>
        </div>
      </div>
      <div class="form-grid">
        <div class="field">
          <label>Tên Hội đồng (Tab)</label>
          <input type="text" id="meta-name" value="${esc(council.name)}" />
        </div>
        <div class="field">
          <label>Tiêu đề kỳ thi</label>
          <input type="text" id="meta-examTitle" value="${esc(council.examTitle)}" />
        </div>
        <div class="field">
          <label>Khối / Cơ sở / Đợt thi</label>
          <input type="text" id="meta-cohortTitle" value="${esc(council.cohortTitle)}" />
        </div>
        <div class="field">
          <label>Năm học</label>
          <input type="text" id="meta-schoolYear" value="${esc(council.schoolYear)}" />
        </div>
        <div class="field">
          <label>Số Quyết định đính kèm (File 1B)</label>
          <input type="text" id="meta-decisionText" value="${esc(council.decisionText)}" />
        </div>
        <div class="field">
          <label>Giờ bắt đầu buổi thi</label>
          <input type="text" id="meta-sessionTimeInfo" value="${esc(council.sessionTimeInfo)}" />
        </div>
        <div class="field">
          <label>Lưu ý giờ có mặt (File 1B)</label>
          <input type="text" id="meta-arrivalNote" value="${esc(council.arrivalNote)}" />
        </div>
        <div class="field">
          <label>Cơ quan chủ quản (Dòng 1 — File 1A, 1B)</label>
          <input type="text" id="meta-orgLine1" value="${esc(orgLine1Val)}" placeholder="VD: SỞ GIÁO DỤC & ĐÀO TẠO TP. HCM" />
        </div>
        <div class="field">
          <label>Đơn vị / Trường (Dòng 2 — File 1A, 1B)</label>
          <input type="text" id="meta-orgLine2" value="${esc(orgLine2Val)}" placeholder="VD: TRƯỜNG THPT / TT.GDNN-GDTX..." />
        </div>
        <div class="field">
          <label>Tên đơn vị dòng 3 (tuỳ chọn — File 1A, 1B)</label>
          <input type="text" id="meta-orgLine3" value="${esc(orgLine3Val)}" placeholder="Để trống nếu tên trường chỉ có 1 dòng" />
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">2. Nhập file Excel danh sách Giáo viên toàn trường</h2>
          <p class="card-desc">Tự động nhận diện cả <strong>file Excel danh sách giáo viên đơn giản</strong> lẫn <strong>file mẫu DS GIÁM THỊ COI THI (nhiều sheet)</strong>.</p>
        </div>
        <button class="btn btn-sm btn-outline" id="btn-dl-template">⬇ Tải file Excel mẫu nhập GV</button>
      </div>
      <div class="dropzone" id="teacher-dropzone">
        <div class="dropzone-title">📥 Kéo thả file Excel (.xlsx) hoặc CSV (.csv) vào đây, hoặc bấm để chọn file</div>
        <div class="dropzone-sub">Hỗ trợ đọc trực tiếp file <code>DS GIÁM THỊ COI THI_HK1.xlsx</code> (tách luôn các sheet khối/cơ sở) hoặc bảng danh sách GV bất kỳ có cột Họ, Tên, Môn dạy.</div>
        <input type="file" id="input-teacher-file" accept=".xlsx,.csv,.tsv" hidden />
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">3. Danh sách Giáo viên Hội đồng (${council.teachers.length} người · ${weakCount} sức khoẻ yếu)</h2>
          <p class="card-desc">Đánh dấu ❤️ <strong>Sức khoẻ yếu</strong> và chọn các phòng ưu tiên (ví dụ tầng trệt P1–P6) để app tự động xếp đúng phòng hoặc điều chỉnh thủ công ở Bước 4.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-sm btn-primary" id="btn-add-teacher">+ Thêm Giáo viên</button>
          ${
            state.masterTeachers.length > 0
              ? `<button class="btn btn-sm btn-outline" id="btn-pull-master">📋 Chọn từ DS toàn trường (${state.masterTeachers.length})</button>`
              : ''
          }
        </div>
      </div>

      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <input type="text" id="teacher-search" placeholder="🔍 Tìm theo tên, môn dạy, ghi chú..." value="${esc(teacherSearch)}" style="max-width:300px" />
        <select id="teacher-subj-filter" style="max-width:190px">
          <option value="ALL">Tất cả môn (${council.teachers.length})</option>
          ${subjectsSet.map((s) => `<option value="${esc(s)}" ${teacherSubjFilter === s ? 'selected' : ''}>Môn: ${esc(s)}</option>`).join('')}
        </select>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th class="c" style="width:46px">TT</th>
              <th>HỌ ĐỆM</th>
              <th>TÊN</th>
              <th>MÔN DẠY / VAI TRÒ</th>
              <th class="c">SỨC KHOẺ YẾU</th>
              <th>PHÒNG ƯU TIÊN</th>
              <th>GHI CHÚ</th>
              <th class="c" style="width:90px">THAO TÁC</th>
            </tr>
          </thead>
          <tbody id="teacher-tbody">
            ${renderTeacherRowsHtml(council, filteredTeachers)}
          </tbody>
        </table>
      </div>
    </div>

    <div class="step-footer">
      <span></span>
      <button class="btn btn-primary" id="btn-next-1">Tiếp theo: Phòng thi &amp; Buổi thi →</button>
    </div>
  `;

  // Bind metadata inputs on input so changes sync immediately
  const bindMeta = (id, fn, updateTabs = false) => {
    const inp = document.getElementById(id);
    if (inp) {
      inp.oninput = () => {
        fn(inp.value);
        saveState();
        if (updateTabs) renderCouncilTabs();
      };
    }
  };
  bindMeta('meta-name', (v) => (council.name = v.trim() || council.name), true);
  bindMeta('meta-examTitle', (v) => (council.examTitle = v));
  bindMeta('meta-cohortTitle', (v) => (council.cohortTitle = v));
  bindMeta('meta-schoolYear', (v) => (council.schoolYear = v));
  bindMeta('meta-decisionText', (v) => (council.decisionText = v));
  bindMeta('meta-sessionTimeInfo', (v) => (council.sessionTimeInfo = v));
  bindMeta('meta-arrivalNote', (v) => (council.arrivalNote = v));
  bindMeta('meta-orgLine1', (v) => (state.appMeta.orgLine1 = v));
  bindMeta('meta-orgLine2', (v) => {
    state.appMeta.orgLine2 = v;
    syncShortOrgName();
  });
  bindMeta('meta-orgLine3', (v) => {
    state.appMeta.orgLine3 = v;
    syncShortOrgName();
  });

  // Download template
  document.getElementById('btn-dl-template').onclick = async () => {
    const bytes = await generateBlankTeacherTemplateXlsx();
    downloadBlob(bytes, 'Mau_Danh_Sach_Giao_Vien_Toan_Truong.xlsx');
    toast('Đã tải file Excel mẫu danh sách giáo viên.');
  };

  // Teacher file upload (click + drag/drop)
  const dz = document.getElementById('teacher-dropzone');
  const fileInp = document.getElementById('input-teacher-file');
  dz.onclick = () => fileInp.click();
  dz.ondragover = (e) => {
    e.preventDefault();
    dz.classList.add('dragover');
  };
  dz.ondragleave = () => dz.classList.remove('dragover');
  dz.ondrop = (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    if (e.dataTransfer.files[0]) handleTeacherFileUpload(e.dataTransfer.files[0]);
  };
  fileInp.onchange = () => {
    if (fileInp.files[0]) handleTeacherFileUpload(fileInp.files[0]);
  };

  const teacherTbody = document.getElementById('teacher-tbody');
  bindTeacherRowEvents(teacherTbody, council);

  // Debounced in-place search (keeps cursor & avoids full page re-render)
  document.getElementById('teacher-search').oninput = (e) => {
    teacherSearch = e.target.value;
    if (_searchTimer) clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => {
      const tb = document.getElementById('teacher-tbody');
      if (!tb) return;
      tb.innerHTML = renderTeacherRowsHtml(council, getFilteredTeachers(council));
      bindTeacherRowEvents(tb, council);
    }, 120);
  };
  document.getElementById('teacher-subj-filter').onchange = (e) => {
    teacherSubjFilter = e.target.value;
    teacherTbody.innerHTML = renderTeacherRowsHtml(council, getFilteredTeachers(council));
    bindTeacherRowEvents(teacherTbody, council);
  };

  // Add teacher
  document.getElementById('btn-add-teacher').onclick = () => {
    openModal(
      `
      <h3 style="margin-top:0">Thêm Giáo viên mới</h3>
      <div class="form-grid">
        <div class="field"><label>Họ và tên (hoặc Họ đệm)</label><input id="new-gv-name" type="text" placeholder="VD: Nguyễn Văn AN" /></div>
        <div class="field"><label>Môn dạy / Vai trò</label><input id="new-gv-subj" type="text" placeholder="VD: Toán, Văn, Lý, Học vụ, GT..." /></div>
      </div>
      <div style="margin-top:10px">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
          <input type="checkbox" id="new-gv-weak" /> ❤️ Giáo viên có sức khoẻ yếu (ưu tiên phòng tầng trệt)
        </label>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
        <button class="btn btn-outline" id="m-cancel">Huỷ</button>
        <button class="btn btn-primary" id="m-save">Thêm vào Hội đồng</button>
      </div>
    `,
      (box, close) => {
        box.querySelector('#m-cancel').onclick = close;
        box.querySelector('#m-save').onclick = () => {
          const full = box.querySelector('#new-gv-name').value.trim();
          const subj = box.querySelector('#new-gv-subj').value.trim() || 'Khác';
          const weak = box.querySelector('#new-gv-weak').checked;
          if (!full) {
            toast('Vui lòng nhập họ và tên giáo viên.', 'warn');
            return;
          }
          const { ho, ten } = splitVietnameseName(full);
          const groundIds = council.rooms.filter((r) => r.zone === 'Tầng trệt').map((r) => r.id);
          const newT = {
            id: nextId('gv'),
            ho,
            ten,
            subject: subj,
            defaultDuty: 'x',
            healthLimited: weak,
            allowedRooms: weak ? groundIds : [],
            note: weak ? 'Sức khoẻ yếu' : '',
          };
          council.teachers.push(newT);
          state.masterTeachers.push({ ...newT });
          council.dutyMatrix[newT.id] = {};
          council.sessions.forEach((s) => {
            council.dutyMatrix[newT.id][s.id] = 'x';
          });
          close();
          render();
          toast(`Đã thêm ${formatFullName(ho, ten)}.`);
        };
      }
    );
  };

  // Pull from master teachers
  const pullBtn = document.getElementById('btn-pull-master');
  if (pullBtn) {
    pullBtn.onclick = () => openPullMasterModal(council);
  }

  document.getElementById('btn-next-1').onclick = () => {
    currentStep = 2;
    render();
  };
}

async function handleTeacherFileUpload(file) {
  try {
    const buf = await file.arrayBuffer();
    const res = await importTeacherWorkbook(buf, file.name, {
      excludedRoomNumbers: state.appMeta?.excludedRoomNumbers ?? '13',
    });
    if (res.mode === 'matrix' && res.councils.length > 0) {
      state.masterTeachers = res.teachers;
      if (smartCtrl) smartCtrl.syncMasterFromClassic(res.teachers);
      state.councils = res.councils;
      state.activeCouncilId = res.councils[0].id;
      if (res.orgHeader) {
        state.appMeta.orgLine1 = res.orgHeader.orgLine1 || '';
        state.appMeta.orgLine2 = res.orgHeader.orgLine2 || '';
        state.appMeta.orgLine3 = res.orgHeader.orgLine3 || '';
        syncShortOrgName();
      }
      activeSessionTabId = null;
      previewSessionFilter = null;
      swapSelection = null;
      selectedRoomIds.clear();
      toast(
        `Đã nhập thành công ${res.councils.length} hội đồng từ "${file.name}" (${res.teachers.length} giáo viên toàn trường).`
      );
      render();
    } else if (res.mode === 'simple') {
      state.masterTeachers = res.teachers;
      if (smartCtrl) smartCtrl.syncMasterFromClassic(res.teachers);
      const council = getActiveCouncil();
      council.teachers = res.teachers.map((t) => ({ ...t }));
      council.dutyMatrix = {};
      council.teachers.forEach((t) => {
        council.dutyMatrix[t.id] = {};
        council.sessions.forEach((s) => {
          council.dutyMatrix[t.id][s.id] = t.defaultDuty || 'x';
        });
      });
      council.schedule = null;
      toast(`Đã nhập ${res.teachers.length} giáo viên vào hội đồng "${council.name}".`);
      render();
    }
  } catch (err) {
    console.error(err);
    toast(err.message || 'Lỗi khi đọc file Excel.', 'err');
  }
}

function openPickAllowedRoomsModal(council, teacher) {
  const allowedSet = new Set(teacher.allowedRooms || []);
  openModal(
    `
    <h3 style="margin-top:0">Chọn phòng ưu tiên cho ${esc(formatFullName(teacher.ho, teacher.ten))}</h3>
    <p style="font-size:13px;color:#475569;margin-top:0">Các phòng tô viền xanh là phòng được đánh dấu <strong>Tầng trệt</strong>.</p>
    <div style="display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap">
      <button class="btn btn-xs btn-outline" id="m-sel-ground">Chọn tất cả phòng Tầng trệt</button>
      <button class="btn btn-xs btn-outline" id="m-sel-clear">Bỏ chọn hết</button>
    </div>
    <div class="room-chip-grid">
      ${council.rooms
        .map(
          (r) => `
          <label class="room-chip ${r.zone === 'Tầng trệt' ? 'ground' : ''}">
            <input type="checkbox" class="m-rm-chk" value="${r.id}" ${allowedSet.has(r.id) ? 'checked' : ''} />
            <span>${esc(r.name)} (${r.studentCount} HS)</span>
          </label>
        `
        )
        .join('')}
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
      <button class="btn btn-outline" id="m-cancel">Đóng</button>
      <button class="btn btn-primary" id="m-save">Lưu phòng ưu tiên</button>
    </div>
  `,
    (box, close) => {
      const groundIds = new Set(council.rooms.filter((r) => r.zone === 'Tầng trệt').map((r) => r.id));
      box.querySelector('#m-sel-ground').onclick = () => {
        box.querySelectorAll('.m-rm-chk').forEach((c) => {
          c.checked = groundIds.has(c.value);
        });
      };
      box.querySelector('#m-sel-clear').onclick = () => {
        box.querySelectorAll('.m-rm-chk').forEach((c) => (c.checked = false));
      };
      box.querySelector('#m-cancel').onclick = close;
      box.querySelector('#m-save').onclick = () => {
        teacher.allowedRooms = Array.from(box.querySelectorAll('.m-rm-chk'))
          .filter((c) => c.checked)
          .map((c) => c.value);
        close();
        render();
      };
    }
  );
}

function openPullMasterModal(council) {
  const existingKeys = new Set(council.teachers.map((t) => stripAccentsUpper(`${t.ho} ${t.ten}`)));
  const available = state.masterTeachers.filter(
    (t) => !existingKeys.has(stripAccentsUpper(`${t.ho} ${t.ten}`))
  );
  openModal(
    `
    <h3 style="margin-top:0">Chọn thêm Giáo viên từ DS toàn trường</h3>
    ${
      available.length === 0
        ? '<p>Tất cả giáo viên trong danh sách toàn trường đã có mặt trong Hội đồng này.</p>'
        : `
          <div style="margin-bottom:8px">
            <button class="btn btn-xs btn-outline" id="m-all">Chọn tất cả (${available.length})</button>
          </div>
          <div class="room-chip-grid" style="max-height:320px">
            ${available
              .map(
                (t, idx) => `
              <label class="room-chip">
                <input type="checkbox" class="m-gv-chk" value="${idx}" />
                <span>${esc(formatFullName(t.ho, t.ten))} (${esc(t.subject)})</span>
              </label>
            `
              )
              .join('')}
          </div>
        `
    }
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
      <button class="btn btn-outline" id="m-cancel">Đóng</button>
      ${available.length ? '<button class="btn btn-primary" id="m-add">Thêm vào Hội đồng</button>' : ''}
    </div>
  `,
    (box, close) => {
      box.querySelector('#m-cancel').onclick = close;
      const allBtn = box.querySelector('#m-all');
      if (allBtn) {
        allBtn.onclick = () => box.querySelectorAll('.m-gv-chk').forEach((c) => (c.checked = true));
      }
      const addBtn = box.querySelector('#m-add');
      if (addBtn) {
        addBtn.onclick = () => {
          let added = 0;
          box.querySelectorAll('.m-gv-chk').forEach((c) => {
            if (!c.checked) return;
            const src = available[Number(c.value)];
            const copy = { ...src, id: nextId('gv'), allowedRooms: [] };
            council.teachers.push(copy);
            council.dutyMatrix[copy.id] = {};
            council.sessions.forEach((s) => {
              council.dutyMatrix[copy.id][s.id] = src.defaultDuty || 'x';
            });
            added++;
          });
          close();
          render();
          toast(`Đã thêm ${added} giáo viên vào hội đồng.`);
        };
      }
    }
  );
}

// ============================================================================
// STEP 2: PHÒNG THI & BUỔI THI
// ============================================================================
function deleteRoomsByIds(council, idSet) {
  if (!idSet || idSet.size === 0) return [];
  const toDelete = council.rooms.filter((r) => idSet.has(r.id));
  if (toDelete.length === 0) return [];
  if (council.rooms.length - toDelete.length < 1) {
    toast('Cần giữ lại ít nhất 1 phòng thi trong Hội đồng.', 'warn');
    return [];
  }

  council.rooms = council.rooms.filter((r) => !idSet.has(r.id));
  council.sessions.forEach((s) => {
    if (Array.isArray(s.roomIds)) {
      s.roomIds = s.roomIds.filter((id) => !idSet.has(id));
    }
  });
  if (council.pins) {
    Object.values(council.pins).forEach((sessPins) => {
      if (!sessPins) return;
      idSet.forEach((rid) => delete sessPins[rid]);
    });
  }
  council.teachers.forEach((t) => {
    if (Array.isArray(t.allowedRooms)) {
      t.allowedRooms = t.allowedRooms.filter((id) => !idSet.has(id));
    }
  });
  council.schedule = null;
  swapSelection = null;
  idSet.forEach((id) => selectedRoomIds.delete(id));
  return toDelete;
}

function getNextAvailableRoomName(council, excludedSpec = '13') {
  const excluded = parseExcludedSpec(excludedSpec);
  const usedNames = new Set(council.rooms.map((r) => stripAccentsUpper(r.name)));
  let maxP = 0;
  council.rooms.forEach((r) => {
    const m = stripAccentsUpper(r.name).match(/^P(\d+)$/);
    if (m) maxP = Math.max(maxP, parseInt(m[1], 10));
  });
  let candidate = maxP + 1;
  while (
    excluded.has(String(candidate)) ||
    excluded.has(`P${candidate}`) ||
    usedNames.has(`P${candidate}`)
  ) {
    candidate++;
  }
  return `P${candidate}`;
}

function renderStep2(main, council) {
  const totalStudents = council.rooms.reduce((s, r) => s + (Number(r.studentCount) || 0), 0);
  const validRoomIdSet = new Set(council.rooms.map((r) => r.id));
  for (const id of Array.from(selectedRoomIds)) {
    if (!validRoomIdSet.has(id)) selectedRoomIds.delete(id);
  }
  const hasP13 = council.rooms.some((r) => matchesRoomQuery(r.name, '13'));
  const zeroCount = council.rooms.filter((r) => (Number(r.studentCount) || 0) <= 0).length;
  const allSelected = council.rooms.length > 0 && selectedRoomIds.size === council.rooms.length;
  const excludedSpec = state.appMeta?.excludedRoomNumbers ?? '13';

  main.innerHTML = `
    <div class="grid-2">
      <!-- Left: Room Management -->
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">1. Danh sách Phòng thi (${council.rooms.length} phòng · ${totalStudents} thí sinh)</h2>
            <p class="card-desc">Tên phòng &amp; sĩ số sẽ tự động đồng bộ vào Đề thi, Thu bài, Điểm danh.</p>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <label class="btn btn-sm btn-outline file-btn">
              📄 Nhập PDF Thống kê KTTT
              <input type="file" id="input-room-pdf" accept=".pdf" hidden />
            </label>
            <label class="btn btn-sm btn-outline file-btn">
              📊 Nhập Excel/CSV Phòng
              <input type="file" id="input-room-xlsx" accept=".xlsx,.csv" hidden />
            </label>
          </div>
        </div>

        <details style="margin-bottom:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px">
          <summary style="cursor:pointer;font-weight:700;color:#1d4ed8">⚡ Tạo nhanh dãy phòng hoặc Dán từ Excel/PDF</summary>
          <div class="form-grid" style="margin-top:10px">
            <div class="field"><label>Tiền tố</label><input type="text" id="qr-prefix" value="P" /></div>
            <div class="field"><label>Từ số</label><input type="number" id="qr-from" value="1" /></div>
            <div class="field"><label>Đến số</label><input type="number" id="qr-to" value="42" /></div>
            <div class="field"><label>Bỏ qua số</label><input type="text" id="qr-exclude" value="${esc(excludedSpec)}" /></div>
            <div class="field"><label>Phòng đặc biệt thêm</label><input type="text" id="qr-extra" value="CN1, CN2, HT1, HT2" /></div>
            <div class="field"><label>Sĩ số mặc định</label><input type="number" id="qr-cnt" value="28" /></div>
            <div class="field"><label>Đánh dấu Tầng trệt</label><input type="text" id="qr-gf" value="1-6" /></div>
          </div>
          <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm btn-primary" id="btn-gen-rooms">Tạo danh sách phòng (thay thế)</button>
            <button class="btn btn-sm btn-outline" id="btn-paste-rooms">📋 Dán danh sách phòng từ Excel/PDF</button>
          </div>
        </details>

        <!-- Room Cleanup Toolbar -->
        <div class="room-cleanup-bar">
          <div class="room-cleanup-title">🚫 Xoá phòng không sử dụng</div>
          <div class="room-cleanup-controls">
            <input type="text" id="quick-del-rooms-input" placeholder="Nhập phòng bỏ qua (VD: 13 hoặc P13, P20, HT2)" />
            <button class="btn btn-sm btn-ghost-danger" id="btn-quick-del-rooms">🚫 Xoá phòng không dùng</button>
            ${
              hasP13
                ? `<button class="btn btn-sm btn-danger-solid" id="btn-del-p13">🚫 Xoá ngay P13</button>`
                : ''
            }
            <button class="btn btn-sm btn-outline" id="btn-del-zero-rooms" ${zeroCount === 0 ? 'disabled' : ''}>
              🧹 Xoá phòng sĩ số = 0 (${zeroCount})
            </button>
            <button class="btn btn-sm btn-ghost-danger" id="btn-del-selected-rooms" ${selectedRoomIds.size === 0 ? 'disabled' : ''}>
              🗑️ Xoá phòng đã chọn (${selectedRoomIds.size})
            </button>
          </div>
        </div>

        <div style="margin-bottom:8px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <button class="btn btn-sm btn-outline" id="btn-add-room">+ Thêm 1 phòng</button>
          <button class="btn btn-sm btn-outline" id="btn-sort-rooms">↕ Sắp xếp tên phòng</button>
          <span style="font-size:12px;color:#64748b">Mẹo: Tích chọn nhiều phòng ở cột đầu hoặc nhập số phòng cần bỏ (VD: <code>13</code>) rồi bấm Xoá.</span>
        </div>

        <div class="table-wrap" style="max-height:420px">
          <table class="data-table room-table">
            <thead>
              <tr>
                <th class="c" style="width:36px"><input type="checkbox" id="chk-all-rooms" ${allSelected ? 'checked' : ''} title="Chọn / bỏ chọn tất cả" /></th>
                <th class="c" style="width:44px">TT</th>
                <th>TÊN PHÒNG</th>
                <th class="c" style="width:92px">SỐ THÍ SINH</th>
                <th>KHU VỰC / TẦNG</th>
                <th class="c" style="width:65px">XOÁ</th>
              </tr>
            </thead>
            <tbody>
              ${council.rooms
                .map(
                  (rm, idx) => `
                  <tr class="${selectedRoomIds.has(rm.id) ? 'row-selected' : ''}">
                    <td class="c"><input type="checkbox" class="rm-select-chk" data-id="${rm.id}" ${selectedRoomIds.has(rm.id) ? 'checked' : ''} /></td>
                    <td class="c">${idx + 1}</td>
                    <td><input type="text" class="rm-edit rm-name-inp" data-id="${rm.id}" data-field="name" value="${esc(rm.name)}" style="font-weight:700" /></td>
                    <td><input type="number" class="rm-edit rm-cnt-inp" data-id="${rm.id}" data-field="studentCount" value="${rm.studentCount}" min="0" /></td>
                    <td>
                      <select class="rm-edit rm-zone-inp" data-id="${rm.id}" data-field="zone">
                        <option value="" ${!rm.zone ? 'selected' : ''}>—</option>
                        <option value="Tầng trệt" ${rm.zone === 'Tầng trệt' ? 'selected' : ''}>Tầng trệt</option>
                        <option value="Lầu 1" ${rm.zone === 'Lầu 1' ? 'selected' : ''}>Lầu 1</option>
                        <option value="Lầu 2" ${rm.zone === 'Lầu 2' ? 'selected' : ''}>Lầu 2</option>
                        <option value="Lầu 3" ${rm.zone === 'Lầu 3' ? 'selected' : ''}>Lầu 3</option>
                      </select>
                    </td>
                    <td class="c"><button class="btn btn-xs btn-ghost-danger btn-del-rm" data-id="${rm.id}">Xoá</button></td>
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Right: Exam Sessions -->
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">2. Danh sách Buổi thi / Môn thi (${council.sessions.length} buổi)</h2>
            <p class="card-desc">Hệ thống tự nhận diện môn thi (kể cả môn tổ hợp như <code>HOÁ/SỬ-SINH/ĐỊA</code>) để tránh xếp trùng GV dạy môn đó.</p>
          </div>
          <button class="btn btn-sm btn-primary" id="btn-add-session">+ Thêm Buổi thi</button>
        </div>

        <div class="table-wrap" style="max-height:500px">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:58px">MÃ</th>
                <th style="width:95px">THỨ</th>
                <th style="width:105px">NGÀY THI</th>
                <th>MÔN THI</th>
                <th style="width:68px">THỜI GIAN</th>
                <th class="c" style="width:105px">PHÒNG THI</th>
                <th class="c" style="width:60px">XOÁ</th>
              </tr>
            </thead>
            <tbody>
              ${council.sessions
                .map((s) => {
                  const detected = parseExamSubjects(s.subject);
                  const activeCnt = getSessionActiveRooms(council, s).length;
                  return `<tr>
                    <td><input type="text" class="ss-edit" data-id="${s.id}" data-field="code" value="${esc(s.code)}" /></td>
                    <td><input type="text" class="ss-edit" data-id="${s.id}" data-field="weekday" value="${esc(s.weekday)}" /></td>
                    <td><input type="text" class="ss-edit" data-id="${s.id}" data-field="date" value="${esc(s.date)}" /></td>
                    <td>
                      <input type="text" class="ss-edit" data-id="${s.id}" data-field="subject" value="${esc(s.subject)}" style="font-weight:700" />
                      <div style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap">
                        ${
                          detected.length > 0
                            ? detected.map((k) => `<span class="badge badge-blue">${subjectKeyToDisplay(k)}</span>`).join('')
                            : '<span class="badge badge-gray">Chưa nhận diện môn</span>'
                        }
                      </div>
                    </td>
                    <td><input type="text" class="ss-edit" data-id="${s.id}" data-field="duration" value="${esc(s.duration)}" /></td>
                    <td class="c">
                      <button class="btn btn-xs btn-outline btn-sess-rooms" data-id="${s.id}">${activeCnt}/${council.rooms.length} phòng</button>
                    </td>
                    <td class="c"><button class="btn btn-xs btn-ghost-danger btn-del-ss" data-id="${s.id}">Xoá</button></td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="step-footer">
      <button class="btn btn-outline" id="btn-prev-2">← Bước 1: Giáo viên</button>
      <button class="btn btn-primary" id="btn-next-2">Tiếp theo: Lịch trực (x / VP / GS) →</button>
    </div>
  `;

  // Room uploads
  document.getElementById('input-room-pdf').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const buf = await f.arrayBuffer();
      const groups = await importRoomsFromPdf(buf);
      openPdfGroupPickerModal(council, groups);
    } catch (err) {
      toast(err.message || 'Không đọc được file PDF.', 'err');
    }
  };

  document.getElementById('input-room-xlsx').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const buf = await f.arrayBuffer();
      const rms = await importRoomsFromExcel(buf, f.name);
      if (rms.length === 0) throw new Error('Không tìm thấy dòng phòng thi hợp lệ.');
      applyNewRooms(council, rms);
      toast(`Đã nhập ${rms.length} phòng thi từ "${f.name}".`);
      render();
    } catch (err) {
      toast(err.message || 'Lỗi khi nhập phòng thi.', 'err');
    }
  };

  document.getElementById('btn-gen-rooms').onclick = () => {
    const exVal = document.getElementById('qr-exclude').value;
    state.appMeta.excludedRoomNumbers = exVal;
    const rms = generateQuickRooms({
      prefix: document.getElementById('qr-prefix').value.trim() || 'P',
      from: parseInt(document.getElementById('qr-from').value, 10) || 1,
      to: parseInt(document.getElementById('qr-to').value, 10) || 10,
      exclude: exVal,
      extra: document.getElementById('qr-extra').value,
      defaultCount: parseInt(document.getElementById('qr-cnt').value, 10) || 28,
      groundFloorRange: document.getElementById('qr-gf').value,
    });
    selectedRoomIds.clear();
    applyNewRooms(council, rms);
    toast(`Đã tạo ${rms.length} phòng thi.`);
    render();
  };

  // Room cleanup handlers
  const runQuickRoomDelete = (queryText) => {
    const matched = council.rooms.filter((r) => matchesRoomQuery(r.name, queryText));
    if (matched.length === 0) {
      toast(`Không tìm thấy phòng nào khớp với "${queryText}".`, 'warn');
      return;
    }
    const deleted = deleteRoomsByIds(council, new Set(matched.map((r) => r.id)));
    if (deleted.length > 0) {
      render();
      toast(`Đã xoá ${deleted.length} phòng: ${deleted.map((r) => r.name).join(', ')}.`);
    }
  };

  document.getElementById('btn-quick-del-rooms').onclick = () => {
    const inp = document.getElementById('quick-del-rooms-input');
    const q = inp ? inp.value.trim() : '';
    if (!q) {
      toast('Nhập tên hoặc số phòng cần xoá (ví dụ: 13 hoặc P13, P20).', 'warn');
      return;
    }
    runQuickRoomDelete(q);
  };

  document.getElementById('quick-del-rooms-input').onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('btn-quick-del-rooms').click();
    }
  };

  const delP13Btn = document.getElementById('btn-del-p13');
  if (delP13Btn) {
    delP13Btn.onclick = () => runQuickRoomDelete('13');
  }

  document.getElementById('btn-del-zero-rooms').onclick = () => {
    const zeros = council.rooms.filter((r) => (Number(r.studentCount) || 0) <= 0);
    if (zeros.length === 0) return;
    const deleted = deleteRoomsByIds(council, new Set(zeros.map((r) => r.id)));
    if (deleted.length > 0) {
      render();
      toast(`Đã xoá ${deleted.length} phòng sĩ số = 0: ${deleted.map((r) => r.name).join(', ')}.`);
    }
  };

  document.getElementById('btn-del-selected-rooms').onclick = () => {
    if (selectedRoomIds.size === 0) return;
    const deleted = deleteRoomsByIds(council, new Set(selectedRoomIds));
    if (deleted.length > 0) {
      render();
      toast(`Đã xoá ${deleted.length} phòng đã chọn: ${deleted.map((r) => r.name).join(', ')}.`);
    }
  };

  const syncRoomSelectionUi = () => {
    const delSelBtn = document.getElementById('btn-del-selected-rooms');
    if (delSelBtn) {
      delSelBtn.textContent = `🗑️ Xoá phòng đã chọn (${selectedRoomIds.size})`;
      delSelBtn.disabled = selectedRoomIds.size === 0;
    }
    const chkAll = document.getElementById('chk-all-rooms');
    if (chkAll) {
      chkAll.checked = council.rooms.length > 0 && selectedRoomIds.size === council.rooms.length;
    }
  };

  const chkAllRooms = document.getElementById('chk-all-rooms');
  if (chkAllRooms) {
    chkAllRooms.onchange = () => {
      if (chkAllRooms.checked) {
        council.rooms.forEach((r) => selectedRoomIds.add(r.id));
      } else {
        selectedRoomIds.clear();
      }
      main.querySelectorAll('.rm-select-chk').forEach((c) => {
        c.checked = selectedRoomIds.has(c.dataset.id);
        const tr = c.closest('tr');
        if (tr) tr.classList.toggle('row-selected', c.checked);
      });
      syncRoomSelectionUi();
    };
  }

  main.querySelectorAll('.rm-select-chk').forEach((chk) => {
    chk.onchange = () => {
      if (chk.checked) selectedRoomIds.add(chk.dataset.id);
      else selectedRoomIds.delete(chk.dataset.id);
      const tr = chk.closest('tr');
      if (tr) tr.classList.toggle('row-selected', chk.checked);
      syncRoomSelectionUi();
    };
  });

  document.getElementById('btn-paste-rooms').onclick = () => {
    openModal(
      `
      <h3 style="margin-top:0">Dán danh sách phòng thi từ Excel / PDF</h3>
      <p style="font-size:13px;color:#475569">Mỗi dòng gồm: <code>Tên phòng</code> và <code>Số thí sinh</code> (ví dụ: <code>P1 30</code> hoặc copy trực tiếp 2–3 cột từ bảng Thống kê KTTT).</p>
      <textarea id="paste-rooms-txt" rows="10" placeholder="10 P1 30&#10;10 P2 30&#10;10 P3 28"></textarea>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
        <button class="btn btn-outline" id="m-cancel">Huỷ</button>
        <button class="btn btn-primary" id="m-apply">Áp dụng (thay thế DS phòng)</button>
      </div>
    `,
      (box, close) => {
        box.querySelector('#m-cancel').onclick = close;
        box.querySelector('#m-apply').onclick = () => {
          const rms = parseRoomsFromText(box.querySelector('#paste-rooms-txt').value);
          if (rms.length === 0) {
            toast('Không nhận diện được dòng phòng thi nào.', 'warn');
            return;
          }
          applyNewRooms(council, rms);
          close();
          render();
          toast(`Đã nhập ${rms.length} phòng thi.`);
        };
      }
    );
  };

  document.getElementById('btn-add-room').onclick = () => {
    const newRm = {
      id: nextId('rm'),
      name: getNextAvailableRoomName(council, state.appMeta?.excludedRoomNumbers ?? '13'),
      studentCount: 28,
      zone: '',
    };
    council.rooms.push(newRm);
    council.sessions.forEach((s) => {
      if (Array.isArray(s.roomIds)) s.roomIds.push(newRm.id);
    });
    render();
  };

  document.getElementById('btn-sort-rooms').onclick = () => {
    council.rooms.sort((a, b) => compareRoomNames(a.name, b.name));
    render();
  };

  main.querySelectorAll('.rm-edit').forEach((inp) => {
    inp.onchange = () => {
      const rm = council.rooms.find((x) => x.id === inp.dataset.id);
      if (!rm) return;
      rm[inp.dataset.field] =
        inp.dataset.field === 'studentCount' ? Number(inp.value) || 0 : inp.value.trim();
      if (inp.dataset.field === 'studentCount' || inp.dataset.field === 'name') {
        render();
      } else {
        saveState();
        renderCouncilTabs();
      }
    };
  });

  main.querySelectorAll('.btn-del-rm').forEach((btn) => {
    btn.onclick = () => {
      const deleted = deleteRoomsByIds(council, new Set([btn.dataset.id]));
      if (deleted.length > 0) {
        render();
        toast(`Đã xoá phòng ${deleted[0].name}.`);
      }
    };
  });

  document.getElementById('btn-add-session').onclick = () => {
    const newSess = {
      id: nextId('buoi'),
      code: `T${council.sessions.length + 1}`,
      weekday: 'THỨ HAI',
      date: '',
      subject: 'MÔN MỚI',
      duration: "45'",
      roomIds: council.rooms.map((r) => r.id),
    };
    council.sessions.push(newSess);
    council.teachers.forEach((t) => {
      if (!council.dutyMatrix[t.id]) council.dutyMatrix[t.id] = {};
      council.dutyMatrix[t.id][newSess.id] = t.defaultDuty || 'x';
    });
    render();
  };

  main.querySelectorAll('.ss-edit').forEach((inp) => {
    inp.onchange = () => {
      const s = council.sessions.find((x) => x.id === inp.dataset.id);
      if (!s) return;
      s[inp.dataset.field] = inp.value.trim();
      if (inp.dataset.field === 'subject') render();
      else saveState();
    };
  });

  main.querySelectorAll('.btn-sess-rooms').forEach((btn) => {
    btn.onclick = () => {
      const sess = council.sessions.find((x) => x.id === btn.dataset.id);
      if (sess) openSessionRoomPickerModal(council, sess);
    };
  });

  main.querySelectorAll('.btn-del-ss').forEach((btn) => {
    btn.onclick = () => {
      if (council.sessions.length <= 1) {
        toast('Cần giữ lại ít nhất 1 buổi thi.', 'warn');
        return;
      }
      council.sessions = council.sessions.filter((x) => x.id !== btn.dataset.id);
      render();
    };
  });

  document.getElementById('btn-prev-2').onclick = () => {
    currentStep = 1;
    render();
  };
  document.getElementById('btn-next-2').onclick = () => {
    currentStep = 3;
    render();
  };
}

function applyNewRooms(council, newRooms) {
  council.rooms = newRooms;
  const allIds = newRooms.map((r) => r.id);
  council.sessions.forEach((s) => {
    s.roomIds = [...allIds];
  });
  council.pins = {};
  council.schedule = null;
  // Reset teacher allowedRooms cleanly to ground floor if weak-health
  const gfIds = newRooms.filter((r) => r.zone === 'Tầng trệt').map((r) => r.id);
  council.teachers.forEach((t) => {
    if (t.healthLimited) t.allowedRooms = [...gfIds];
    else t.allowedRooms = [];
  });
}

function openPdfGroupPickerModal(council, groups) {
  openModal(
    `
    <h3 style="margin-top:0">Chọn Nhóm phòng thi từ file PDF (${groups.length} nhóm)</h3>
    <p style="font-size:13px;color:#475569">Tích chọn các nhóm thuộc Hội đồng <strong>${esc(council.name)}</strong>:</p>
    <div style="display:flex;flex-direction:column;gap:6px;max-height:340px;overflow-y:auto">
      ${groups
        .map(
          (g, idx) => `
          <label style="display:flex;align-items:center;justify-content:space-between;border:1px solid #e2e8f0;padding:8px 10px;border-radius:8px;cursor:pointer">
            <span><input type="checkbox" class="pdf-grp-chk" value="${idx}" /> <strong>Nhóm ${esc(g.group)}</strong> (Khối ${esc(g.grade)})</span>
            <span class="badge badge-blue">${g.rooms.length} phòng · ${g.totalStudents} HS</span>
          </label>
        `
        )
        .join('')}
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
      <button class="btn btn-outline" id="m-cancel">Huỷ</button>
      <button class="btn btn-primary" id="m-apply">Nhập các nhóm đã chọn</button>
    </div>
  `,
    (box, close) => {
      box.querySelector('#m-cancel').onclick = close;
      box.querySelector('#m-apply').onclick = () => {
        const chosenRooms = [];
        box.querySelectorAll('.pdf-grp-chk').forEach((c) => {
          if (!c.checked) return;
          groups[Number(c.value)].rooms.forEach((rm) => chosenRooms.push({ ...rm, id: nextId('rm') }));
        });
        if (chosenRooms.length === 0) {
          toast('Vui lòng chọn ít nhất 1 nhóm.', 'warn');
          return;
        }
        applyNewRooms(council, chosenRooms);
        close();
        render();
        toast(`Đã nhập ${chosenRooms.length} phòng thi từ file PDF.`);
      };
    }
  );
}

function openSessionRoomPickerModal(council, sess) {
  const curSet = new Set(getSessionActiveRooms(council, sess).map((r) => r.id));
  openModal(
    `
    <h3 style="margin-top:0">Phòng thi áp dụng cho buổi: ${esc(sess.subject)}</h3>
    <div style="display:flex;gap:8px;margin-bottom:8px">
      <button class="btn btn-xs btn-outline" id="m-all">Chọn tất cả</button>
      <button class="btn btn-xs btn-outline" id="m-none">Bỏ chọn hết</button>
    </div>
    <div class="room-chip-grid">
      ${council.rooms
        .map(
          (r) => `
          <label class="room-chip">
            <input type="checkbox" class="s-rm-chk" value="${r.id}" ${curSet.has(r.id) ? 'checked' : ''} />
            <span>${esc(r.name)} (${r.studentCount})</span>
          </label>
        `
        )
        .join('')}
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
      <button class="btn btn-outline" id="m-cancel">Đóng</button>
      <button class="btn btn-primary" id="m-save">Lưu</button>
    </div>
  `,
    (box, close) => {
      box.querySelector('#m-all').onclick = () =>
        box.querySelectorAll('.s-rm-chk').forEach((c) => (c.checked = true));
      box.querySelector('#m-none').onclick = () =>
        box.querySelectorAll('.s-rm-chk').forEach((c) => (c.checked = false));
      box.querySelector('#m-cancel').onclick = close;
      box.querySelector('#m-save').onclick = () => {
        const ids = Array.from(box.querySelectorAll('.s-rm-chk'))
          .filter((c) => c.checked)
          .map((c) => c.value);
        if (ids.length === 0) {
          toast('Mỗi buổi thi cần ít nhất 1 phòng.', 'warn');
          return;
        }
        sess.roomIds = ids;
        council.schedule = null;
        close();
        render();
      };
    }
  );
}

// ============================================================================
// STEP 3: LỊCH TRỰC (x / VP / GS / NGHỈ)
// ============================================================================
function buildStep3KpiHtml(council) {
  const sessions = council.sessions;
  const teachers = council.teachers;
  const dutyMatrix = council.dutyMatrix || {};
  return sessions
    .map((s) => {
      const rCnt = getSessionActiveRooms(council, s).length;
      let xCnt = 0;
      let vpCnt = 0;
      let gsCnt = 0;
      teachers.forEach((t) => {
        const mk = dutyMatrix[t.id]?.[s.id] || '';
        if (mk === 'x') xCnt++;
        else if (mk === 'VP') vpCnt++;
        else if (mk === 'GS') gsCnt++;
      });
      const statusCls = xCnt < rCnt ? 'err' : xCnt < 2 * rCnt ? 'warn' : 'ok';
      const note =
        xCnt < rCnt
          ? `Thiếu ${rCnt - xCnt} GT cho GT1!`
          : xCnt < 2 * rCnt
          ? `${rCnt} GT1 + ${xCnt - rCnt} GT2 (luân phiên)`
          : `${rCnt} GT1 + ${rCnt} GT2 + ${xCnt - 2 * rCnt} GT3`;
      return `<div class="kpi-card ${statusCls}">
        <div class="kpi-label">${esc(s.code)}: ${esc(s.subject)} (${esc(s.date)})</div>
        <div class="kpi-val">${xCnt} GT <span style="font-size:13px;font-weight:500">/ ${rCnt} phòng</span></div>
        <div class="kpi-sub">${note} · VP: ${vpCnt} · GS: ${gsCnt}</div>
      </div>`;
    })
    .join('');
}

function renderStep3(main, council) {
  const sessions = council.sessions;
  const teachers = council.teachers;
  const dutyMatrix = council.dutyMatrix || {};

  main.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Lịch trực Giám thị theo từng buổi (Bấm vào ô để đổi: x → VP → GS → Nghỉ)</h2>
          <p class="card-desc"><code>x</code> = Tham gia coi thi phòng thi · <code>VP</code> = Trực văn phòng · <code>GS</code> = Giám sát hội đồng · <code>—</code> = Không coi buổi này.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <label class="btn btn-sm btn-outline" style="cursor:pointer" title="Nhập Danh sách GV nghỉ coi thi (.xlsx / .csv) để tự động loại khỏi buổi nghỉ">
            🚫 Đối chiếu GV nghỉ (.xlsx)
            <input type="file" id="classic-leave-inp" accept=".xlsx,.xls,.csv" style="display:none" />
          </label>
          <button class="btn btn-sm btn-outline" id="btn-all-x">Đặt tất cả = x</button>
          <button class="btn btn-sm btn-outline" id="btn-hv-vp">Đặt Học vụ = VP</button>
        </div>
      </div>

      <div class="kpi-grid" id="step3-kpi-grid">${buildStep3KpiHtml(council)}</div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th class="c" style="width:45px">TT</th>
              <th>HỌ VÀ TÊN</th>
              <th>MÔN</th>
              ${sessions
                .map(
                  (s) =>
                    `<th class="c">${esc(s.subject)}<div style="font-weight:400;font-size:11px;color:#475569">${esc(s.weekday)} ${esc(s.date)}</div></th>`
                )
                .join('')}
              <th class="c">Cả hàng</th>
            </tr>
          </thead>
          <tbody>
            ${teachers
              .map(
                (t, idx) => `
                <tr>
                  <td class="c">${idx + 1}</td>
                  <td>
                    <strong>${esc(formatFullName(t.ho, t.ten))}</strong>
                    ${t.healthLimited ? ' <span class="badge badge-danger">❤️ Yếu</span>' : ''}
                  </td>
                  <td>${esc(t.subject)}</td>
                  ${sessions
                    .map((s) => {
                      const mk = dutyMatrix[t.id]?.[s.id] || '';
                      const cls =
                        mk === 'x'
                          ? 'duty-x'
                          : mk === 'VP'
                          ? 'duty-VP'
                          : mk === 'GS'
                          ? 'duty-GS'
                          : 'duty-empty';
                      return `<td class="c">
                        <button class="duty-btn ${cls}" data-tid="${t.id}" data-sid="${s.id}">${mk || '—'}</button>
                      </td>`;
                    })
                    .join('')}
                  <td class="c">
                    <button class="btn btn-xs btn-outline btn-row-cycle" data-tid="${t.id}" title="Áp dụng chu kỳ cho cả hàng">↻ Hàng</button>
                  </td>
                </tr>
              `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div class="step-footer">
      <button class="btn btn-outline" id="btn-prev-3">← Bước 2: Phòng &amp; Buổi thi</button>
      <button class="btn btn-primary" id="btn-next-3">Tiếp theo: Xếp Giám thị Tự động →</button>
    </div>
  `;

  const cycleOrder = ['x', 'VP', 'GS', ''];
  const dutyClassFor = (mk) =>
    mk === 'x' ? 'duty-x' : mk === 'VP' ? 'duty-VP' : mk === 'GS' ? 'duty-GS' : 'duty-empty';
  const applyDutyBtnVisual = (btn, mk) => {
    btn.className = `duty-btn ${dutyClassFor(mk)}`;
    btn.textContent = mk || '—';
  };
  const refreshStep3Kpis = () => {
    const kpiEl = document.getElementById('step3-kpi-grid');
    if (kpiEl) kpiEl.innerHTML = buildStep3KpiHtml(council);
    saveState();
  };

  main.querySelectorAll('.duty-btn').forEach((btn) => {
    btn.onclick = () => {
      const { tid, sid } = btn.dataset;
      if (!council.dutyMatrix[tid]) council.dutyMatrix[tid] = {};
      const cur = council.dutyMatrix[tid][sid] || '';
      const nxt = cycleOrder[(cycleOrder.indexOf(cur) + 1) % cycleOrder.length];
      council.dutyMatrix[tid][sid] = nxt;
      council.schedule = null;
      applyDutyBtnVisual(btn, nxt);
      refreshStep3Kpis();
    };
  });

  main.querySelectorAll('.btn-row-cycle').forEach((btn) => {
    btn.onclick = () => {
      const tid = btn.dataset.tid;
      if (!council.dutyMatrix[tid]) council.dutyMatrix[tid] = {};
      const first = council.dutyMatrix[tid][sessions[0]?.id] || '';
      const nxt = cycleOrder[(cycleOrder.indexOf(first) + 1) % cycleOrder.length];
      sessions.forEach((s) => {
        council.dutyMatrix[tid][s.id] = nxt;
      });
      council.schedule = null;
      const tr = btn.closest('tr');
      if (tr) {
        tr.querySelectorAll('.duty-btn').forEach((b) => applyDutyBtnVisual(b, nxt));
      }
      refreshStep3Kpis();
    };
  });

  document.getElementById('btn-all-x').onclick = () => {
    teachers.forEach((t) => {
      if (!council.dutyMatrix[t.id]) council.dutyMatrix[t.id] = {};
      sessions.forEach((s) => (council.dutyMatrix[t.id][s.id] = 'x'));
    });
    council.schedule = null;
    render();
    toast('Đã đặt tất cả giáo viên tham gia coi thi (x).');
  };

  document.getElementById('btn-hv-vp').onclick = () => {
    teachers.forEach((t) => {
      if (stripAccentsUpper(t.subject).includes('HỌC VỤ') || stripAccentsUpper(t.subject).includes('HOC VU')) {
        if (!council.dutyMatrix[t.id]) council.dutyMatrix[t.id] = {};
        sessions.forEach((s) => (council.dutyMatrix[t.id][s.id] = 'VP'));
      }
    });
    council.schedule = null;
    render();
    toast('Đã đặt cán bộ Học vụ trực VP.');
  };

  document.getElementById('classic-leave-inp').onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const lv = await importLeaveScheduleXlsx(await f.arrayBuffer(), f.name);
      const lvMatch = matchMatrixToMaster(lv, teachers, {});
      let clearedSlots = 0;
      const affectedTeachers = new Set();
      sessions.forEach((s) => {
        const hint = stripAccentsUpper(`${s.periodOfDay || ''} ${s.code || ''} ${s.subject || ''} ${s.weekday || ''}`);
        const inferredPeriod = s.periodOfDay
          ? normalizePeriodOfDay(s.periodOfDay)
          : hint.includes('CHIỀU') || hint.includes('CHIEU')
            ? 'Chiều'
            : hint.includes('TỐI') || hint.includes('TOI')
              ? 'Tối'
              : 'Sáng';
        const shiftProbe = {
          date: s.date || '',
          weekday: s.weekday || '',
          periodOfDay: inferredPeriod,
        };
        teachers.forEach((t) => {
          const chk = isTeacherOnLeaveForShift(t.id, shiftProbe, lv, lvMatch);
          if (chk.onLeave) {
            if (!council.dutyMatrix[t.id]) council.dutyMatrix[t.id] = {};
            if (council.dutyMatrix[t.id][s.id]) {
              council.dutyMatrix[t.id][s.id] = '';
              clearedSlots++;
              affectedTeachers.add(t.id);
            }
          }
        });
      });
      council.schedule = null;
      render();
      toast(
        `Đã đối chiếu file nghỉ (${lvMatch.stats.matchedCount}/${lv.rows.length} GV khớp): bỏ phân công ${clearedSlots} lượt của ${affectedTeachers.size} GV.`,
        clearedSlots > 0 ? 'ok' : 'warn'
      );
    } catch (err) {
      toast(`Lỗi đọc file GV nghỉ: ${err.message}`, 'err');
    }
  };

  document.getElementById('btn-prev-3').onclick = () => {
    currentStep = 2;
    render();
  };
  document.getElementById('btn-next-3').onclick = () => {
    currentStep = 4;
    if (!council.schedule) {
      runAutoSchedule(council, false);
    } else {
      render();
    }
  };
}

// ============================================================================
// STEP 4: XẾP GIÁM THỊ TỰ ĐỘNG & ĐIỀU CHỈNH THỦ CÔNG
// ============================================================================
function runAutoSchedule(council, freshSeed = false) {
  const autoBtn = document.getElementById('btn-auto-run');
  const altBtn = document.getElementById('btn-alt-run');
  if (autoBtn) {
    autoBtn.disabled = true;
    autoBtn.textContent = '⏳ Đang xếp...';
  }
  if (altBtn) altBtn.disabled = true;

  requestAnimationFrame(() => {
    if (freshSeed) seedCounter += 97;
    const res = scheduleCouncil(council, {
      rules: state.rules,
      seed: seedCounter,
      restarts: 6,
    });
    council.schedule = res.schedule;
    swapSelection = null;
    render();
    if (res.audit.hasCritical) {
      toast('Đã xếp xong, vui lòng xem cảnh báo trên bảng kiểm tra chất lượng.', 'warn');
    } else {
      toast('Đã xếp Giám thị tối ưu — 0 trùng phòng, 0 trùng cặp, cân bằng vai trò!', 'ok');
    }
  });
}

function renderStep4(main, council) {
  const schedule = council.schedule;
  const audit = schedule ? auditSchedule(council, schedule, state.rules) : null;
  const tMap = new Map(council.teachers.map((t) => [t.id, t]));
  const sess =
    council.sessions.find((s) => s.id === activeSessionTabId) || council.sessions[0];

  const ruleDefs = [
    ['exactRoomProctorsOnly', 'Chỉ lấy đủ số GT cho số phòng quy định (2 GT/phòng, không lấy dư sang GT3)'],
    ['noRoomRepeat', 'Không lặp lại phòng thi đã coi ở buổi khác'],
    ['noPairRepeat', 'Không xếp 2 giám thị coi chung cặp lặp lại'],
    ['avoidOwnSubject', 'Tránh xếp GV coi trùng môn mình dạy (ưu tiên đẩy sang GT2 nếu thiếu người)'],
    ['avoidSameSubjectPair', 'Tránh xếp 2 giám thị cùng môn dạy vào chung 1 phòng'],
    ['balanceRoles', 'Cân bằng luân phiên GT1 / GT2 / GT3 công bằng giữa các buổi'],
    ['respectWeakHealth', 'Ưu tiên giữ GV sức khoẻ yếu ở đúng phòng được chọn'],
  ];

  let auditHtml = '';
  if (audit) {
    const kpi = (label, val, sub, isOk) => `
      <div class="kpi-card ${isOk ? 'ok' : 'warn'}">
        <div class="kpi-label">${label}</div>
        <div class="kpi-val">${val}</div>
        <div class="kpi-sub">${sub}</div>
      </div>
    `;
    auditHtml = `
      <div class="kpi-grid">
        ${kpi('Trùng phòng giữa các buổi', audit.roomRepeats.length, audit.roomRepeats.length === 0 ? 'Đạt chuẩn 100%' : 'Cần kiểm tra lại', audit.roomRepeats.length === 0)}
        ${kpi('Trùng cặp GT1–GT2', audit.pairRepeats.length, audit.pairRepeats.length === 0 ? 'Đạt chuẩn 100%' : 'Có cặp gặp lại', audit.pairRepeats.length === 0)}
        ${kpi('Coi đúng môn dạy', `GT1: ${audit.ownSubjectGT1.length} · GT2: ${audit.ownSubjectGT2.length}`, 'Càng thấp càng tốt', audit.ownSubjectGT1.length === 0)}
        ${kpi('2 GT cùng môn chung phòng', audit.sameSubjectPairs.length, 'Cùng môn dạy trong 1 phòng', audit.sameSubjectPairs.length === 0)}
        ${kpi('Chênh lệch lượt GT2', audit.gt2Spread, `Độ lệch max-min (≤ 1 là công bằng)`, audit.gt2Spread <= 1)}
        ${kpi('GV sức khoẻ yếu sai phòng', audit.weakHealthViolations.length, audit.weakHealthViolations.length === 0 ? 'Đúng phòng ưu tiên' : 'Ngoài danh sách phòng', audit.weakHealthViolations.length === 0)}
      </div>
      ${
        audit.duplicateInSession.length > 0
          ? `<div class="badge badge-danger" style="padding:8px 12px;margin-bottom:10px;display:block">
              ⚠️ Cảnh báo trùng người trong cùng buổi: ${audit.duplicateInSession
                .map((d) => `${formatFullName(tMap.get(d.teacherId)?.ho, tMap.get(d.teacherId)?.ten)} (${d.sessionName}: ${d.places.join(' & ')})`)
                .join('; ')}
            </div>`
          : ''
      }
    `;
  }

  main.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Xếp Giám thị Tự động &amp; Điều chỉnh Thủ công</h2>
          <p class="card-desc">Bấm <strong>⚡ Xếp Giám thị Tự động</strong> để tạo lịch tối ưu, sau đó có thể 📌 <strong>Ghim</strong>, ⇄ <strong>Đổi chỗ 2 cú nhấp chuột</strong>, hoặc chọn trực tiếp từng ô (nhất là cho GV sức khoẻ yếu).</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-primary" id="btn-auto-run">⚡ Xếp Giám thị Tự động</button>
          <button class="btn btn-outline" id="btn-alt-run">🎲 Xếp phương án khác</button>
        </div>
      </div>

      <div class="rules-grid">
        ${ruleDefs
          .map(
            ([k, lbl]) => `
            <label class="rule-item">
              <input type="checkbox" class="rule-chk" data-rule="${k}" ${state.rules[k] ? 'checked' : ''} />
              <span>${lbl}</span>
            </label>
          `
          )
          .join('')}
      </div>

      ${auditHtml}
    </div>

    ${
      !schedule
        ? `<div class="card" style="text-align:center;padding:36px">
            <p style="font-size:15px;color:#475569">Chưa có bảng phân công. Nhấn nút <strong>⚡ Xếp Giám thị Tự động</strong> ở trên để bắt đầu.</p>
          </div>`
        : `
          <div class="card">
            <div class="card-header">
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button class="btn btn-sm ${scheduleSubTab === 'rooms' ? 'btn-primary' : 'btn-outline'}" id="subtab-rooms">🏫 Phân công theo Buổi &amp; Phòng</button>
                <button class="btn btn-sm ${scheduleSubTab === 'teachers' ? 'btn-primary' : 'btn-outline'}" id="subtab-teachers">👩‍🏫 Tổng hợp theo Giáo viên</button>
              </div>
              ${
                swapSelection
                  ? `<span class="badge badge-blue">⇄ Đang chọn đổi chỗ — bấm nút ⇄ ở ô thứ 2 để hoán đổi (hoặc bấm lại để huỷ)</span>`
                  : ''
              }
            </div>

            ${
              scheduleSubTab === 'rooms'
                ? renderScheduleRoomsTab(council, sess, schedule, audit, tMap)
                : renderScheduleTeachersTab(council, audit)
            }
          </div>
        `
    }

    <div class="step-footer">
      <button class="btn btn-outline" id="btn-prev-4">← Bước 3: Lịch trực</button>
      <button class="btn btn-primary" id="btn-next-4">Tiếp theo: Xem trước &amp; Xuất 4 File →</button>
    </div>
  `;

  main.querySelectorAll('.rule-chk').forEach((chk) => {
    chk.onchange = () => {
      state.rules[chk.dataset.rule] = chk.checked;
      saveState();
    };
  });

  document.getElementById('btn-auto-run').onclick = () => runAutoSchedule(council, false);
  document.getElementById('btn-alt-run').onclick = () => runAutoSchedule(council, true);

  if (schedule) {
    document.getElementById('subtab-rooms').onclick = () => {
      scheduleSubTab = 'rooms';
      render();
    };
    document.getElementById('subtab-teachers').onclick = () => {
      scheduleSubTab = 'teachers';
      render();
    };

    main.querySelectorAll('.sess-tab-btn').forEach((b) => {
      b.onclick = () => {
        activeSessionTabId = b.dataset.sid;
        swapSelection = null;
        render();
      };
    });

    // Pin toggles
    main.querySelectorAll('.btn-pin-slot').forEach((btn) => {
      btn.onclick = () => {
        const { sid, rid, role } = btn.dataset;
        const curVal = schedule.sessions[sid]?.rooms?.[rid]?.[role];
        if (!council.pins[sid]) council.pins[sid] = {};
        if (!council.pins[sid][rid]) council.pins[sid][rid] = {};
        if (council.pins[sid][rid][role]) {
          delete council.pins[sid][rid][role];
        } else if (curVal) {
          council.pins[sid][rid][role] = curVal;
        }
        render();
      };
    });

    // 2-click swap
    main.querySelectorAll('.btn-swap-slot').forEach((btn) => {
      btn.onclick = () => {
        const { sid, rid, role } = btn.dataset;
        if (!swapSelection || swapSelection.sessionId !== sid) {
          swapSelection = { sessionId: sid, roomId: rid, role };
          render();
          return;
        }
        if (swapSelection.roomId === rid && swapSelection.role === role) {
          swapSelection = null;
          render();
          return;
        }
        const rA = schedule.sessions[sid].rooms[swapSelection.roomId];
        const rB = schedule.sessions[sid].rooms[rid];
        const tmp = rA[swapSelection.role] || null;
        rA[swapSelection.role] = rB[role] || null;
        rB[role] = tmp;
        swapSelection = null;
        render();
        toast('Đã hoán đổi vị trí hai giám thị và kiểm tra lại xung đột.');
      };
    });

    // Direct teacher picker modal
    main.querySelectorAll('.slot-trigger').forEach((btn) => {
      btn.onclick = () => {
        const { sid, rid, role } = btn.dataset;
        const targetSess = council.sessions.find((s) => s.id === sid);
        if (targetSess) openSlotTeacherPickerModal(council, targetSess, rid, role);
      };
    });
  }

  document.getElementById('btn-prev-4').onclick = () => {
    currentStep = 3;
    render();
  };
  document.getElementById('btn-next-4').onclick = () => {
    currentStep = 5;
    render();
  };
}

function openSlotTeacherPickerModal(council, sess, roomId, role) {
  const rm = council.rooms.find((r) => r.id === roomId);
  const sessAssign = council.schedule?.sessions?.[sess.id] || { rooms: {} };
  const curId = sessAssign.rooms?.[roomId]?.[role] || '';
  const activePool = council.teachers.filter(
    (t) => (council.dutyMatrix[t.id]?.[sess.id] || '') === 'x'
  );

  // Map where each teacher is currently placed in this session
  const placedMap = new Map();
  Object.entries(sessAssign.rooms || {}).forEach(([rId, pair]) => {
    const rObj = council.rooms.find((x) => x.id === rId);
    const rName = rObj ? rObj.name : rId;
    if (pair.gt1) placedMap.set(pair.gt1, `${rName} (GT1)`);
    if (pair.gt2) placedMap.set(pair.gt2, `${rName} (GT2)`);
  });
  (sessAssign.gt3 || []).forEach((tid) => placedMap.set(tid, 'GT3'));

  const renderList = (q = '') => {
    const qUp = stripAccentsUpper(q);
    const list = activePool.filter((t) => {
      if (!qUp) return true;
      return stripAccentsUpper(`${t.ho} ${t.ten} ${t.subject}`).includes(qUp);
    });
    return list
      .map((t) => {
        const curPlace = placedMap.get(t.id);
        const isCur = t.id === curId;
        return `<button class="picker-item ${isCur ? 'active' : ''}" data-tid="${t.id}">
          <span>
            ${t.healthLimited ? '❤️ ' : ''}<strong>${esc(formatFullName(t.ho, t.ten))}</strong>
            <span class="badge badge-gray" style="margin-left:6px">${esc(t.subject)}</span>
          </span>
          <span style="font-size:12px;color:${isCur ? '#1d4ed8' : '#64748b'}">
            ${isCur ? '✓ Đang chọn' : curPlace ? `Đang ở ${esc(curPlace)}` : 'Chưa xếp'}
          </span>
        </button>`;
      })
      .join('');
  };

  openModal(
    `
    <h3 style="margin-top:0">Chọn ${role === 'gt1' ? 'Giám thị 1' : 'Giám thị 2'} — ${esc(rm?.name || '')} (${esc(sess.subject)})</h3>
    <div style="display:flex;gap:8px;margin-bottom:10px">
      <input type="text" id="picker-search" placeholder="🔍 Tìm nhanh tên hoặc môn dạy..." />
      <button class="btn btn-sm btn-ghost-danger" id="picker-clear">— Bỏ trống</button>
    </div>
    <div id="picker-list" class="picker-list">${renderList('')}</div>
    <div style="display:flex;justify-content:flex-end;margin-top:12px">
      <button class="btn btn-outline" id="m-cancel">Đóng</button>
    </div>
  `,
    (box, close) => {
      const listEl = box.querySelector('#picker-list');
      const searchInp = box.querySelector('#picker-search');
      const bindClicks = () => {
        listEl.querySelectorAll('.picker-item').forEach((item) => {
          item.onclick = () => {
            if (!council.schedule.sessions[sess.id].rooms[roomId]) {
              council.schedule.sessions[sess.id].rooms[roomId] = { gt1: null, gt2: null };
            }
            council.schedule.sessions[sess.id].rooms[roomId][role] = item.dataset.tid;
            close();
            render();
          };
        });
      };
      bindClicks();
      searchInp.focus();
      searchInp.oninput = () => {
        listEl.innerHTML = renderList(searchInp.value);
        bindClicks();
      };
      box.querySelector('#picker-clear').onclick = () => {
        if (!council.schedule.sessions[sess.id].rooms[roomId]) {
          council.schedule.sessions[sess.id].rooms[roomId] = { gt1: null, gt2: null };
        }
        council.schedule.sessions[sess.id].rooms[roomId][role] = null;
        close();
        render();
      };
      box.querySelector('#m-cancel').onclick = close;
    }
  );
}

function renderScheduleRoomsTab(council, sess, schedule, audit, tMap) {
  const rooms = getSessionActiveRooms(council, sess);
  const sessAssign = schedule.sessions[sess.id] || { rooms: {}, gt3: [] };
  const activePool = council.teachers.filter(
    (t) => (council.dutyMatrix[t.id]?.[sess.id] || '') === 'x'
  );
  const vpList = council.teachers.filter(
    (t) => (council.dutyMatrix[t.id]?.[sess.id] || '') === 'VP'
  );
  const gsList = council.teachers.filter(
    (t) => (council.dutyMatrix[t.id]?.[sess.id] || '') === 'GS'
  );
  const gt3List = (sessAssign.gt3 || []).map((id) => tMap.get(id)).filter(Boolean);

  const dupSet = new Set(
    audit.duplicateInSession
      .filter((d) => d.sessionId === sess.id)
      .map((d) => d.teacherId)
  );
  const weakSet = new Set(
    audit.weakHealthViolations
      .filter((w) => w.sessionId === sess.id)
      .map((w) => `${w.roomId}|${w.teacherId}`)
  );
  const repeatRoomSet = new Set(
    audit.roomRepeats
      .filter((r) => r.sessions.includes(sess.id))
      .map((r) => `${r.roomId}|${r.teacherId}`)
  );

  const renderSlotCell = (rm, role) => {
    const curId = sessAssign.rooms?.[rm.id]?.[role] || '';
    const tObj = curId ? tMap.get(curId) : null;
    const isPinned = Boolean(council.pins?.[sess.id]?.[rm.id]?.[role]);
    const isSwapSrc =
      swapSelection &&
      swapSelection.sessionId === sess.id &&
      swapSelection.roomId === rm.id &&
      swapSelection.role === role;
    const isConflict =
      curId &&
      (dupSet.has(curId) ||
        weakSet.has(`${rm.id}|${curId}`) ||
        repeatRoomSet.has(`${rm.id}|${curId}`));

    const labelHtml = tObj
      ? `${tObj.healthLimited ? '❤️ ' : ''}<span class="slot-name">${esc(formatFullName(tObj.ho, tObj.ten))}</span> <span class="slot-subj">(${esc(tObj.subject)})</span>`
      : `<span class="slot-empty">— Trống —</span>`;

    return `
      <div class="slot-box ${isSwapSrc ? 'selected-swap' : ''} ${isPinned ? 'pinned' : ''} ${isConflict ? 'conflict' : ''}">
        <button class="slot-trigger" data-sid="${sess.id}" data-rid="${rm.id}" data-role="${role}" title="Bấm để chọn hoặc đổi giám thị">
          <span class="slot-trigger-text">${labelHtml}</span>
          <span class="slot-caret">▾</span>
        </button>
        <button class="icon-btn btn-pin-slot ${isPinned ? 'active' : ''}" data-sid="${sess.id}" data-rid="${rm.id}" data-role="${role}" title="Ghim cố định trước khi xếp lại">📌</button>
        <button class="icon-btn btn-swap-slot" data-sid="${sess.id}" data-rid="${rm.id}" data-role="${role}" title="Đổi chỗ (bấm 2 ô để hoán đổi)">⇄</button>
      </div>
    `;
  };

  return `
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">
      ${council.sessions
        .map(
          (s) =>
            `<button class="btn btn-sm ${s.id === sess.id ? 'btn-primary' : 'btn-outline'} sess-tab-btn" data-sid="${s.id}">
              ${esc(s.code)}: ${esc(s.subject)} (${esc(s.date)})
            </button>`
        )
        .join('')}
    </div>

    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th class="c" style="width:45px">TT</th>
            <th style="width:110px">PHÒNG THI</th>
            <th>GIÁM THỊ 1 (Nhận đề)</th>
            <th>GIÁM THỊ 2</th>
            <th class="c" style="width:110px">TRẠNG THÁI</th>
          </tr>
        </thead>
        <tbody>
          ${rooms
            .map((rm, idx) => {
              const cell = sessAssign.rooms?.[rm.id] || {};
              const t1 = cell.gt1 ? tMap.get(cell.gt1) : null;
              const t2 = cell.gt2 ? tMap.get(cell.gt2) : null;
              const tags = [];
              if (rm.zone === 'Tầng trệt') tags.push('<span class="badge badge-green">Tầng trệt</span>');
              if (t1 && t1.healthLimited) tags.push('<span class="badge badge-danger">❤️ GT1 yếu</span>');
              if (t2 && t2.healthLimited) tags.push('<span class="badge badge-danger">❤️ GT2 yếu</span>');
              if (t1 && t2 && t1.subject === t2.subject) tags.push('<span class="badge badge-warn">Cùng môn</span>');
              return `<tr>
                <td class="c">${idx + 1}</td>
                <td><strong>${esc(rm.name)}</strong> <span style="color:#64748b;font-size:11.5px">(${rm.studentCount} HS)</span></td>
                <td>${renderSlotCell(rm, 'gt1')}</td>
                <td>${renderSlotCell(rm, 'gt2')}</td>
                <td class="c">${tags.join(' ') || '<span class="badge badge-gray">OK</span>'}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>

    <div style="margin-top:10px;display:flex;gap:12px;flex-wrap:wrap;font-size:12.5px">
      ${gsList.length ? `<span class="badge badge-purple">Giám sát: ${gsList.map((t) => esc(formatFullName(t.ho, t.ten))).join(', ')}</span>` : ''}
      ${vpList.length ? `<span class="badge badge-warn">Văn phòng (VP): ${vpList.map((t) => esc(formatFullName(t.ho, t.ten))).join(', ')}</span>` : ''}
      ${gt3List.length ? `<span class="badge badge-blue">GT3 / Hành lang (${gt3List.length}): ${gt3List.map((t) => esc(formatFullName(t.ho, t.ten))).join(', ')}</span>` : ''}
    </div>
  `;
}

function renderScheduleTeachersTab(council, audit) {
  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th class="c" style="width:44px">TT</th>
            <th>GIÁO VIÊN</th>
            <th>MÔN</th>
            ${council.sessions.map((s) => `<th class="c">${esc(s.subject)}</th>`).join('')}
            <th class="c">GT1</th>
            <th class="c">GT2</th>
            <th class="c">GT3/VP/GS</th>
          </tr>
        </thead>
        <tbody>
          ${council.teachers
            .map((t, idx) => {
              const st = audit.teacherStats[t.id] || {};
              return `<tr>
                <td class="c">${idx + 1}</td>
                <td>
                  <strong>${esc(formatFullName(t.ho, t.ten))}</strong>
                  ${t.healthLimited ? ' <span class="badge badge-danger">❤️ Yếu</span>' : ''}
                </td>
                <td>${esc(t.subject)}</td>
                ${council.sessions
                  .map((s) => {
                    const info = st.roomsBySession?.[s.id];
                    if (!info) return '<td class="c" style="color:#94a3b8">—</td>';
                    if (info.role === 'GT1') {
                      return `<td class="c"><span class="badge badge-blue">${esc(info.roomName)} (GT1)</span></td>`;
                    }
                    if (info.role === 'GT2') {
                      return `<td class="c"><span class="badge badge-green">${esc(info.roomName)} (GT2)</span></td>`;
                    }
                    return `<td class="c"><span class="badge badge-gray">${esc(info.role)}</span></td>`;
                  })
                  .join('')}
                <td class="c"><strong>${st.gt1Count || 0}</strong></td>
                <td class="c"><strong>${st.gt2Count || 0}</strong></td>
                <td class="c">${(st.gt3Count || 0) + (st.vpCount || 0) + (st.gsCount || 0)}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

// ============================================================================
// STEP 5: XEM TRƯỚC & XUẤT 4 BỘ FILE EXCEL + IN / LƯU PDF
// ============================================================================
function renderStep5(main, council) {
  if (!council.schedule) {
    const res = scheduleCouncil(council, { rules: state.rules, seed: seedCounter, restarts: 6 });
    council.schedule = res.schedule;
    saveState();
  }
  const schedule = council.schedule;
  const names = getExportFilenames(council);

  if (
    previewSessionFilter === null ||
    (previewSessionFilter !== 'ALL' && !council.sessions.some((s) => s.id === previewSessionFilter))
  ) {
    previewSessionFilter = council.sessions[0]?.id || 'ALL';
  }

  const docs = [
    {
      id: 'f1a',
      title: '1A. DS Giám thị coi thi (Phòng GT1 - GT2)',
      sub: 'Phân công từng phòng mỗi buổi + Sheet Tổng hợp theo GV (A4 Ngang)',
      file: names.f1a,
    },
    {
      id: 'f1b',
      title: '1B. DS Giám thị đính kèm Quyết định (x / VP)',
      sub: 'Mẫu chuẩn DS GIÁM THỊ COI THI với Quốc hiệu, Quyết định, COUNTIF (A4 Ngang)',
      file: names.f1b,
    },
    {
      id: 'f2',
      title: '2. Biên bản Giao nhận Đề thi (GT1 ký nhận)',
      sub: 'Gồm tên phòng thật, số đề thi, tên GT1 và ô ký nhận (A4 Dọc)',
      file: names.f2,
    },
    {
      id: 'f3',
      title: '3. Biên bản Thu bài thi tại phòng Hội đồng',
      sub: 'Header 3 tầng: Số thí sinh / Số bài thi / Số tờ / Chữ ký GT1 & GT2 (A4 Ngang)',
      file: names.f3,
    },
    {
      id: 'f4',
      title: '4. Bảng Điểm danh Thí sinh các phòng thi',
      sub: 'Cột Ghi tên + Lớp rộng, Vắng, Dự thi và Chữ ký GT1 & GT2 (A4 Ngang)',
      file: names.f4,
    },
  ];

  const previewHtml = renderPreviewHtml(
    previewDocType,
    previewSessionFilter,
    council,
    schedule,
    state.appMeta
  );

  main.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Xuất 5 File Excel chuẩn mẫu in A4 &amp; In trực tiếp / Lưu PDF</h2>
          <p class="card-desc">Chọn biểu mẫu bên dưới để xem trước trực tiếp, tải riêng từng file <code>.xlsx</code> hoặc tải trọn bộ 5 file <code>.zip</code>.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <label style="font-size:12.5px;display:flex;align-items:center;gap:6px">
            Đề dự phòng/phòng (File 2):
            <input type="number" id="extra-papers" value="${Number(state.appMeta.extraPapersPerRoom) || 0}" min="0" max="5" style="width:64px" />
          </label>
          <button class="btn btn-success" id="btn-dl-zip">📦 Tải trọn bộ 5 file (.zip)</button>
          <button class="btn btn-primary" id="btn-print-doc">🖨️ In / Lưu PDF mẫu đang xem</button>
        </div>
      </div>

      <div class="export-grid">
        ${docs
          .map(
            (d) => `
            <div class="export-card ${previewDocType === d.id ? 'active' : ''}">
              <div>
                <div class="export-card-title">${d.title}</div>
                <div class="export-card-sub">${d.sub}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button class="btn btn-xs ${previewDocType === d.id ? 'btn-primary' : 'btn-outline'} btn-preview-doc" data-doc="${d.id}">👁️ Xem trước</button>
                <button class="btn btn-xs btn-success btn-dl-doc" data-doc="${d.id}">⬇ Tải Excel</button>
              </div>
            </div>
          `
          )
          .join('')}
      </div>

      ${
        previewDocType !== 'f1b'
          ? `<div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap">
              <strong>Buổi thi hiển thị khi xem trước / in:</strong>
              <select id="preview-sess-filter" style="max-width:340px">
                <option value="ALL" ${previewSessionFilter === 'ALL' ? 'selected' : ''}>Tất cả các buổi (${council.sessions.length} buổi)</option>
                ${council.sessions
                  .map(
                    (s) =>
                      `<option value="${s.id}" ${previewSessionFilter === s.id ? 'selected' : ''}>${esc(s.code)}: ${esc(s.subject)} (${esc(s.date)})</option>`
                  )
                  .join('')}
              </select>
            </div>`
          : ''
      }

      <div class="preview-viewport">
        ${previewHtml}
      </div>
    </div>

    <div class="step-footer">
      <button class="btn btn-outline" id="btn-prev-5">← Bước 4: Điều chỉnh phân công</button>
      <span></span>
    </div>
  `;

  document.getElementById('extra-papers').onchange = (e) => {
    state.appMeta.extraPapersPerRoom = Math.max(0, parseInt(e.target.value, 10) || 0);
    render();
  };

  main.querySelectorAll('.btn-preview-doc').forEach((btn) => {
    btn.onclick = () => {
      previewDocType = btn.dataset.doc;
      render();
    };
  });

  const sessSel = document.getElementById('preview-sess-filter');
  if (sessSel) {
    sessSel.onchange = () => {
      previewSessionFilter = sessSel.value;
      render();
    };
  }

  const downloadSingleDoc = async (docId) => {
    flushSaveState();
    try {
      if (docId === 'f1a') {
        downloadBlob(await buildFile1A_AssignmentXlsx(council, schedule, state.appMeta), names.f1a);
      } else if (docId === 'f1b') {
        downloadBlob(await buildFile1B_DecisionRosterXlsx(council, state.appMeta, schedule), names.f1b);
      } else if (docId === 'f2') {
        downloadBlob(await buildFile2_ExamPaperReceiptXlsx(council, schedule, state.appMeta), names.f2);
      } else if (docId === 'f3') {
        downloadBlob(await buildFile3_PaperCollectionXlsx(council, schedule, state.appMeta), names.f3);
      } else if (docId === 'f4') {
        downloadBlob(await buildFile4_AttendanceXlsx(council, schedule, state.appMeta), names.f4);
      }
      toast('Đã xuất file Excel thành công!');
    } catch (err) {
      console.error(err);
      toast(err.message || 'Lỗi khi xuất Excel.', 'err');
    }
  };

  main.querySelectorAll('.btn-dl-doc').forEach((btn) => {
    btn.onclick = () => downloadSingleDoc(btn.dataset.doc);
  });

  document.getElementById('btn-dl-zip').onclick = async () => {
    try {
      const zipBytes = await buildAllFilesZip(council, schedule, state.appMeta);
      downloadBlob(zipBytes, names.zip, 'application/zip');
      toast('Đã tải trọn bộ 5 file Excel (.zip)!');
    } catch (err) {
      console.error(err);
      toast(err.message || 'Lỗi khi nén bộ file.', 'err');
    }
  };

  document.getElementById('btn-print-doc').onclick = () => {
    const orient = getDocOrientation(previewDocType);
    const pageStyle = document.getElementById('dynamic-print-page');
    pageStyle.textContent = `@page { size: A4 ${orient}; margin: 9mm; }`;
    document.getElementById('print-root').innerHTML = previewHtml;
    window.print();
  };

  document.getElementById('btn-prev-5').onclick = () => {
    currentStep = 4;
    render();
  };
}

// ============================================================================
// GLOBAL CONTROLS BOOTSTRAP
// ============================================================================
function switchAppMode(mode) {
  appMode = mode === 'classic' ? 'classic' : 'smart';
  const smartRoot = document.getElementById('smart-root');
  const classicRoot = document.getElementById('classic-root');
  const btnSmart = document.getElementById('mode-btn-smart');
  const btnClassic = document.getElementById('mode-btn-classic');
  if (smartRoot) smartRoot.classList.toggle('hidden', appMode !== 'smart');
  if (classicRoot) classicRoot.classList.toggle('hidden', appMode !== 'classic');
  if (btnSmart) btnSmart.classList.toggle('active', appMode === 'smart');
  if (btnClassic) btnClassic.classList.toggle('active', appMode === 'classic');
  if (appMode === 'smart' && smartCtrl) smartCtrl.render();
  else render();
}

function buildOfficialCouncil(smartExam, masterDb) {
  if (!smartExam || !smartExam.assignment) return null;
  const info = smartExam.examInfo || {};
  state.appMeta.orgLine1 = info.orgLine1 ?? state.appMeta.orgLine1;
  state.appMeta.orgLine2 = info.orgLine2 ?? state.appMeta.orgLine2;
  state.appMeta.orgLine3 = info.orgLine3 ?? state.appMeta.orgLine3;
  syncShortOrgName();

  const confirmedShifts = (smartExam.shifts || []).filter((s) => s.confirmed);
  if (confirmedShifts.length === 0) return null;

  const allRoomNamesSet = new Set();
  confirmedShifts.forEach((s) => (s.roomList || []).forEach((r) => allRoomNamesSet.add(r)));
  const roomNames = Array.from(allRoomNamesSet).sort(compareRoomNames);
  const roomConfigs = smartExam.roomConfigs || {};
  const rooms = roomNames.map((name, idx) => {
    const cfg = roomConfigs[name] || {};
    const parsedCnt = Number(cfg.studentCount);
    return {
      id: `rm_${idx + 1}_${name}`,
      name,
      studentCount: Number.isFinite(parsedCnt) && parsedCnt >= 0 ? parsedCnt : 28,
      zone: String(cfg.zone || ''),
    };
  });
  const roomByName = new Map(rooms.map((r) => [r.name, r.id]));

  const teachers = (masterDb.teachers || []).map((mt) => ({
    id: mt.id,
    ho: mt.ho,
    ten: mt.ten,
    subject: mt.subject,
    defaultDuty: mt.role === 'VP' ? 'VP' : mt.role === 'GS' ? 'GS' : 'x',
    healthLimited: Boolean(mt.healthLimited),
    allowedRooms: (mt.allowedRoomNames || [])
      .map((rn) => rooms.find((rm) => matchesRoomQuery(rm.name, rn))?.id)
      .filter(Boolean),
    note: mt.note || '',
  }));

  const sessions = confirmedShifts.map((s, idx) => ({
    id: s.id,
    code: `T${idx + 1}`,
    weekday: (s.weekday || '').toUpperCase(),
    date: s.date || '',
    subject: `${s.subject} (${s.periodOfDay})`,
    duration: s.startTime && s.endTime ? `${s.startTime}-${s.endTime}` : '',
    roomIds: (s.roomList || []).map((rn) => roomByName.get(rn)).filter(Boolean),
  }));

  const dutyMatrix = {};
  teachers.forEach((t) => {
    dutyMatrix[t.id] = {};
  });
  const schedSessions = {};
  confirmedShifts.forEach((s) => {
    const sAssign = smartExam.assignment?.shifts?.[s.id] || { rooms: {}, reserves: [], vp: [], gs: [] };
    (sAssign.vp || []).forEach((id) => {
      if (dutyMatrix[id]) dutyMatrix[id][s.id] = 'VP';
    });
    (sAssign.gs || []).forEach((id) => {
      if (dutyMatrix[id]) dutyMatrix[id][s.id] = 'GS';
    });
    const roomsMap = {};
    (s.roomList || []).forEach((rn) => {
      const rid = roomByName.get(rn);
      if (!rid) return;
      const arr = sAssign.rooms?.[rn] || [];
      roomsMap[rid] = { gt1: arr[0] || null, gt2: arr[1] || null };
      if (arr[0] && dutyMatrix[arr[0]]) dutyMatrix[arr[0]][s.id] = 'x';
      if (arr[1] && dutyMatrix[arr[1]]) dutyMatrix[arr[1]][s.id] = 'x';
    });
    schedSessions[s.id] = { rooms: roomsMap, gt3: [...(sAssign.reserves || [])] };
    (sAssign.reserves || []).forEach((id) => {
      if (dutyMatrix[id]) dutyMatrix[id][s.id] = 'x';
    });
  });

  // Chỉ giữ lại các giáo viên thực tế có tham gia coi thi / trực VP / GS ít nhất 1 ca
  const activeTeachers = teachers.filter((t) => {
    const dm = dutyMatrix[t.id] || {};
    return Object.values(dm).some((v) => v === 'x' || v === 'VP' || v === 'GS');
  });
  const finalTeachers = activeTeachers.length > 0 ? activeTeachers : teachers;
  const finalTeacherIds = new Set(finalTeachers.map((t) => t.id));
  const finalDutyMatrix = {};
  finalTeacherIds.forEach((id) => {
    if (dutyMatrix[id]) finalDutyMatrix[id] = dutyMatrix[id];
  });

  const schedule = {
    generatedAt: new Date().toISOString(),
    seed: smartExam.assignment?.seed || 1001,
    cost: 0,
    rules: { ...state.rules },
    sessions: schedSessions,
  };

  const council = {
    id: `smart_${smartExam.id}`,
    name: `${info.councilName || 'Hội đồng coi thi'}`,
    cohortTitle: info.examName || info.councilName || '',
    examTitle: smartExam.formConfig?.mainTitle || 'DANH SÁCH GIÁM THỊ COI THI',
    schoolYear: info.schoolYear || '2026 - 2027',
    decisionText: `(đính kèm quyết định của ${[info.orgLine2, info.orgLine3].filter(Boolean).join(' - ')})`,
    sessionTimeInfo: info.examPeriodText || '* BUỔI SÁNG: (Bắt đầu từ: 7g30)',
    arrivalNote: smartExam.formConfig?.footerText || '- Giám thị có mặt tại hội đồng thi đúng giờ quy định',
    teachers: finalTeachers,
    rooms,
    sessions,
    dutyMatrix: finalDutyMatrix,
    pins: {},
    schedule,
  };

  return { council, schedule };
}

function syncSmartToClassicCouncil(smartExam, masterDb) {
  const built = buildOfficialCouncil(smartExam, masterDb);
  if (!built) {
    toast('Vui lòng chạy đề xuất phân công ở Bước 5 trước khi xuất biểu mẫu.', 'warn');
    return;
  }
  const existingIdx = state.councils.findIndex((c) => c.id === built.council.id);
  if (existingIdx >= 0) state.councils[existingIdx] = built.council;
  else state.councils.unshift(built.council);
  state.activeCouncilId = built.council.id;
  saveLocalOnly();
  smartCtrl.goToStep(6);
}

function openSyncConflictModal(conflictInfo, applyLoadedBundle) {
  const serverTeachersCount = conflictInfo.serverBundle?.masterDb?.teachers?.length ?? 0;
  const localTeachersCount = smartCtrl?.getStateBundle()?.masterDb?.teachers?.length ?? 0;
  const isEmptyWarn = conflictInfo.reason === 'EMPTY_OVERWRITE';

  openModal(
    `
    <h3 style="margin-top:0;color:#b45309">⚠️ Phát hiện cập nhật mới từ thiết bị khác</h3>
    <p style="font-size:13.5px;color:#334155;line-height:1.55">
      ${
        isEmptyWarn
          ? `Hệ thống đã <strong>chặn ghi đè danh sách trống</strong> để bảo vệ <strong>${serverTeachersCount} giáo viên</strong> đang có trên máy chủ.`
          : `Một thiết bị khác vừa lưu phiên bản mới hơn (Phiên bản <strong>#${conflictInfo.serverRevision}</strong> · <strong>${serverTeachersCount} GV</strong>). Máy của bạn hiện đang có <strong>${localTeachersCount} GV</strong> chưa đồng bộ.`
      }
    </p>
    <p style="font-size:13px;color:#475569;margin-bottom:14px">Vui lòng chọn cách xử lý an toàn:</p>
    <div style="display:flex;flex-direction:column;gap:8px">
      <button class="btn btn-primary" id="cf-merge">🔀 Gộp danh sách GV cả 2 máy (Giữ đủ dữ liệu hai bên — Khuyến nghị)</button>
      <button class="btn btn-success" id="cf-pull">📥 Tải bản mới nhất từ máy chủ (${serverTeachersCount} GV)</button>
      <button class="btn btn-outline" id="cf-force">⬆️ Giữ nguyên bản máy tôi và lưu đè lên máy chủ</button>
    </div>
  `,
    (box, close) => {
      box.querySelector('#cf-pull').onclick = async () => {
        if (conflictInfo.serverBundle) {
          applyLoadedBundle(conflictInfo.serverBundle);
          dbClient.acceptServerRevision(conflictInfo.serverRevision);
        } else {
          const fresh = await dbClient.pullLatestFromServer();
          if (fresh) applyLoadedBundle(fresh);
        }
        close();
        toast('Đã tải bản dữ liệu mới nhất từ máy chủ!', 'ok');
      };

      box.querySelector('#cf-merge').onclick = async () => {
        if (conflictInfo.serverBundle) {
          const total = smartCtrl.mergeWithServerBundle(conflictInfo.serverBundle);
          dbClient.acceptServerRevision(conflictInfo.serverRevision);
          const res = await dbClient.saveNow(getCurrentFullBundle(), { force: true });
          close();
          if (res && !res.conflict) {
            toast(`Đã gộp an toàn và đồng bộ thành công (${total} giáo viên)!`, 'ok');
          }
        } else {
          close();
        }
      };

      box.querySelector('#cf-force').onclick = async () => {
        dbClient.acceptServerRevision(conflictInfo.serverRevision);
        const res = await dbClient.saveNow(getCurrentFullBundle(), { force: true, explicitReset: localTeachersCount === 0 });
        close();
        if (res && !res.conflict) {
          toast('Đã lưu bản dữ liệu trên máy bạn lên máy chủ.', 'ok');
        }
      };
    }
  );
}

async function bootstrap() {
  state = loadState();

  smartCtrl = createSmartController({
    esc,
    toast,
    openModal,
    closeModal,
    downloadBlob,
    generateBlankTeacherTemplateXlsx,
    dbClient,
    officialExport: {
      buildAllFilesZip,
      buildFile1A_AssignmentXlsx,
      buildFile1B_DecisionRosterXlsx,
      buildFile2_ExamPaperReceiptXlsx,
      buildFile3_PaperCollectionXlsx,
      buildFile4_AttendanceXlsx,
      getDocOrientation,
      getExportFilenames,
      renderPreviewHtml,
    },
    buildOfficialCouncil,
    onSmartStateMutated: (opts = {}) => dbClient.scheduleSave(getCurrentFullBundle, opts),
    getAppMeta: () => state.appMeta,
    syncOrgHeaderFromSmart: (info) => {
      state.appMeta.orgLine1 = info.orgLine1 ?? state.appMeta.orgLine1;
      state.appMeta.orgLine2 = info.orgLine2 ?? state.appMeta.orgLine2;
      state.appMeta.orgLine3 = info.orgLine3 ?? state.appMeta.orgLine3;
      syncShortOrgName();
      saveLocalOnly();
    },
    onMasterTeachersUpdated: (masterTeachers, skipRemote = false) => {
      state.masterTeachers = (masterTeachers || []).map((mt) => ({
        id: mt.id,
        ho: mt.ho,
        ten: mt.ten,
        subject: mt.subject,
        defaultDuty: mt.role === 'VP' ? 'VP' : mt.role === 'GS' ? 'GS' : 'x',
        healthLimited: mt.healthLimited,
        allowedRooms: mt.allowedRoomNames || [],
        note: mt.note || '',
      }));
      saveState(false, Boolean(skipRemote));
    },
    renderRoleIndicator: () => {
      const el = document.getElementById('role-badge-text');
      if (el && smartCtrl) el.textContent = smartCtrl.getRoleLabel();
    },
    syncSmartToClassicCouncil,
  });

  const renderSyncPill = (status) => {
    const btn = document.getElementById('btn-sync-now');
    const txt = document.getElementById('sync-status-text');
    if (!btn || !txt || !status) return;
    txt.textContent = status.syncText || 'Đã đồng bộ';
    btn.className = `sync-pill ${status.syncTone || 'ok'}`;
  };

  const applyLoadedBundle = (bundle) => {
    if (bundle.classicState && Array.isArray(bundle.classicState.councils) && bundle.classicState.councils.length > 0) {
      state = bundle.classicState;
      if (!state.rules) state.rules = { ...DEFAULT_RULES };
      saveLocalOnly();
    }
    smartCtrl.restoreStateBundle(
      {
        masterDb: bundle.masterDb,
        smartMeta: bundle.smartMeta,
        smartExam: bundle.smartExam,
      },
      true
    );
  };

  const btnSyncNow = document.getElementById('btn-sync-now');
  if (btnSyncNow) {
    btnSyncNow.onclick = () => {
      const st = dbClient.getStatus();
      openModal(
        `
        <h3 style="margin-top:0">💻 Không gian dữ liệu riêng theo Thiết bị (Device ID)</h3>
        <div class="alert-box ok" style="margin-bottom:12px">
          Dữ liệu của máy này được lưu <strong>độc lập hoàn toàn</strong> theo mã thiết bị riêng bên dưới.
          Thiết bị khác truy cập web sẽ nhận mã thiết bị khác, <strong>không đồng bộ chéo</strong> và <strong>không thể ghi đè</strong> dữ liệu của bạn.
        </div>
        <div class="field" style="margin-bottom:12px">
          <label>Mã thiết bị hiện tại (Device ID)</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="dev-id-display" value="${esc(st.deviceId || '')}" readonly style="font-family:monospace;font-weight:700" />
            <button class="btn btn-outline" id="dev-id-copy">📋 Sao chép</button>
          </div>
        </div>
        <div class="field" style="margin-bottom:12px">
          <label>Đổi sang mã thiết bị khác (tuỳ chọn — nếu muốn mở dữ liệu đã lưu của một mã máy khác)</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="dev-id-switch-inp" placeholder="Nhập mã thiết bị (VD: dev_...)" />
            <button class="btn btn-primary" id="dev-id-switch-btn">Chuyển mã</button>
          </div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:16px">
          <button class="btn btn-sm btn-outline" id="dev-id-new">✨ Tạo mã thiết bị mới (không gian trống)</button>
          <button class="btn btn-outline" id="dev-id-close">Đóng</button>
        </div>
      `,
        (box, close) => {
          box.querySelector('#dev-id-close').onclick = close;
          box.querySelector('#dev-id-copy').onclick = async () => {
            try {
              await navigator.clipboard.writeText(st.deviceId || '');
              toast('Đã sao chép Mã thiết bị vào bộ nhớ tạm!');
            } catch {
              box.querySelector('#dev-id-display').select();
              document.execCommand('copy');
              toast('Đã sao chép Mã thiết bị!');
            }
          };
          box.querySelector('#dev-id-switch-btn').onclick = async () => {
            const targetId = box.querySelector('#dev-id-switch-inp').value.trim();
            if (!targetId) return toast('Vui lòng nhập Mã thiết bị cần chuyển.', 'warn');
            try {
              dbClient.setDeviceId(targetId);
              const fresh = await dbClient.pullLatestFromServer();
              if (fresh && (fresh.masterDb || fresh.smartExam || fresh.classicState)) {
                applyLoadedBundle(fresh);
              } else {
                smartCtrl.restoreStateBundle(
                  {
                    masterDb: { teachers: [], nextCodeNum: 1, updatedAt: new Date().toISOString() },
                    smartMeta: null,
                    smartExam: null,
                  },
                  true
                );
                smartCtrl.resetCurrentExamOnly();
              }
              close();
              toast(`Đã chuyển sang không gian dữ liệu của mã: ${targetId}`);
            } catch (err) {
              toast(err.message || 'Không thể đổi mã thiết bị.', 'err');
            }
          };
          box.querySelector('#dev-id-new').onclick = () => {
            const newId = dbClient.resetToNewDeviceId();
            try {
              localStorage.removeItem(STORAGE_KEY);
              localStorage.removeItem(MASTER_DB_KEY);
              localStorage.removeItem(SMART_META_KEY);
              localStorage.removeItem(SMART_EXAM_KEY);
            } catch {
              // ignore
            }
            close();
            toast(`Đã tạo không gian trống mới (${newId}), đang tải lại...`);
            setTimeout(() => window.location.reload(), 400);
          };
        }
      );
    };
  }

  document.getElementById('btn-role-switch').onclick = () => smartCtrl.cycleQuickRole();

  document.getElementById('btn-load-demo').onclick = () => {
    const curCount = smartCtrl.getStateBundle()?.masterDb?.teachers?.length || 0;
    if (curCount > 0) {
      const ok = window.confirm(
        `Hiện đang có ${curCount} giáo viên trong CSDL gốc. Nạp dữ liệu mẫu sẽ thay thế danh sách hiện tại. Bạn có chắc muốn nạp dữ liệu mẫu không?`
      );
      if (!ok) return;
    }
    const demo = createSyntheticDemoState();
    demo.rules = { ...DEFAULT_RULES };
    smartCtrl.loadDemoIntoSmart(demo);
    toast('Đã tải dữ liệu mẫu tổng hợp (60 GV · 2 ca thi · 10 phòng) & tạo sẵn 5 File QĐ!');
  };

  document.getElementById('btn-save-json').onclick = () => {
    const bundle = smartCtrl.getStateBundle();
    const payload = buildFullSmartBackupPayload(state, bundle.masterDb, bundle.smartMeta, bundle.smartExam);
    const json = JSON.stringify(payload, null, 2);
    downloadBlob(new TextEncoder().encode(json), 'Du_An_Xep_Giam_Thi_Smart.json', 'application/json');
    toast('Đã sao lưu toàn bộ dự án & CSDL ra file .json.');
  };

  document.getElementById('input-load-json').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const txt = await f.text();
      const parsed = JSON.parse(txt);
      if (parsed?.backupFormat === 'xep_giam_thi_smart_bundle_v1') {
        if (parsed.classicState && Array.isArray(parsed.classicState.councils)) {
          state = parsed.classicState;
          if (!state.rules) state.rules = { ...DEFAULT_RULES };
          saveLocalOnly();
        }
        smartCtrl.restoreStateBundle(parsed, false);
        toast('Đã khôi phục trọn bộ dự án từ file JSON.');
        return;
      }
      if (!parsed || !Array.isArray(parsed.councils) || parsed.councils.length === 0) {
        throw new Error('File JSON không đúng định dạng dự án.');
      }
      state = parsed;
      if (!state.rules) state.rules = { ...DEFAULT_RULES };
      saveLocalOnly();
      smartCtrl.loadDemoIntoSmart(parsed);
      toast('Đã chuyển đổi & khôi phục dự án cũ vào giao diện Lọc thông minh.');
    } catch (err) {
      toast(err.message || 'Không đọc được file JSON.', 'err');
    } finally {
      e.target.value = '';
    }
  };

  document.getElementById('btn-reset-all').onclick = () => {
    smartCtrl.resetCurrentExamOnly();
    toast('Đã làm mới kỳ thi hiện tại (vẫn giữ nguyên DS giáo viên gốc & lịch sử).');
  };

  document.getElementById('modal-backdrop').onclick = (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  };

  // Chỉ flush lên server nếu chính tab này có chỉnh sửa chưa lưu (tránh tab xem làm mất dữ liệu máy khác)
  window.addEventListener('beforeunload', () => {
    if (dbClient.isDirty()) flushSaveState();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && dbClient.isDirty()) flushSaveState();
  });

  // Connect to per-device isolated storage (each deviceId owns its own data, zero cross-device sync)
  const dbInit = await dbClient.init({
    getLocalBundle: getCurrentFullBundle,
    applyLoadedBundle,
    onStatus: renderSyncPill,
    onConflict: (info) => {
      openSyncConflictModal(info, applyLoadedBundle);
    },
  });
  renderSyncPill(dbClient.getStatus());

  smartCtrl.render();
  if (dbInit.migrated) {
    toast(`Đã lưu dữ liệu riêng cho thiết bị (${dbClient.getShortDeviceId()})!`, 'ok');
  }
}

bootstrap();
