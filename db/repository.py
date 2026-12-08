# db/repository.py
"""Normalized Repository Pattern mapping the 12 SQL tables <-> Frontend JS state bundle."""

from __future__ import annotations

import hashlib
import json
import re
import threading
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from .adapters import DatabaseAdapter, SYNC_TABLE_ORDER, TABLE_COLUMNS, TABLE_PRIMARY_KEY

_DEVICE_ID_CLEAN_RE = re.compile(r"[^A-Za-z0-9._:-]+")


def sanitize_device_id(raw: Any) -> str:
    s = _DEVICE_ID_CLEAN_RE.sub("", str(raw or "").strip())
    return s[:96]


class StateConflictError(Exception):
    """Raised when a client attempts to overwrite newer server state or wipe teachers."""

    def __init__(self, reason: str, server_revision: int, server_updated_at: str, bundle: Dict[str, Any]):
        super().__init__(reason)
        self.reason = reason
        self.server_revision = server_revision
        self.server_updated_at = server_updated_at
        self.bundle = bundle


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _jdump(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False)


def _jload(raw: Any, default: Any) -> Any:
    if raw is None or raw == "":
        return default
    if not isinstance(raw, str):
        return raw
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return default


def _assign_row_id(exam_id: str, shift_id: str, atype: str, room_name: str, slot_idx: int) -> str:
    raw = f"{exam_id}|{shift_id}|{atype}|{room_name}|{slot_idx}"
    if len(raw) <= 120 and ":" not in raw:
        return raw
    digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:20]
    return f"sa_{digest}_{slot_idx}"


class ExamRepository:
    def __init__(self, primary: DatabaseAdapter, secondary: Optional[DatabaseAdapter] = None):
        self.primary = primary
        self.secondary = secondary
        self._write_lock = threading.RLock()

    def get_revision_info(self) -> Dict[str, Any]:
        rows = self.primary.query_all(
            "SELECT key_name, value_json FROM app_settings WHERE key_name IN ('state_revision', 'state_updated_at')"
        )
        kv = {r["key_name"]: _jload(r["value_json"], None) for r in rows}
        cnt_rows = self.primary.query_all("SELECT COUNT(*) AS cnt FROM teachers")
        t_cnt = int(cnt_rows[0].get("cnt") or 0) if cnt_rows else 0
        try:
            rev = int(kv.get("state_revision") or 0)
        except (TypeError, ValueError):
            rev = 0
        return {
            "revision": rev,
            "updatedAt": str(kv.get("state_updated_at") or ""),
            "teacherCount": t_cnt,
        }

    def _bump_revision_on(self, db: DatabaseAdapter, new_rev: int, now: str) -> None:
        db.upsert_rows(
            "app_settings",
            TABLE_COLUMNS["app_settings"],
            "key_name",
            [
                ("state_revision", _jdump(new_rev), now),
                ("state_updated_at", _jdump(now), now),
            ],
        )

    # ------------------------------------------------------------------
    # PER-DEVICE ISOLATED STATE STORAGE (device_states table)
    # Each device_id owns its own independent data row; Device A never
    # reads or overwrites Device B's data.
    # ------------------------------------------------------------------
    def get_device_revision_info(self, device_id: str) -> Dict[str, Any]:
        did = sanitize_device_id(device_id)
        if not did:
            return self.get_revision_info()
        row = self.primary.query_one(
            "SELECT device_id, revision, teacher_count, updated_at FROM device_states WHERE device_id = ?",
            (did,),
        )
        if not row:
            return {"deviceId": did, "revision": 0, "updatedAt": "", "teacherCount": 0}
        return {
            "deviceId": did,
            "revision": int(row.get("revision") or 0),
            "updatedAt": str(row.get("updated_at") or ""),
            "teacherCount": int(row.get("teacher_count") or 0),
        }

    def load_device_bundle(self, device_id: str) -> Dict[str, Any]:
        did = sanitize_device_id(device_id)
        if not did:
            return self.load_full_bundle()
        row = self.primary.query_one(
            "SELECT device_id, revision, teacher_count, bundle_json, updated_at FROM device_states WHERE device_id = ?",
            (did,),
        )
        if not row:
            return {
                "deviceId": did,
                "revision": 0,
                "updatedAt": "",
                "masterDb": None,
                "smartMeta": None,
                "smartExam": None,
                "classicState": None,
                "dbInfo": {
                    "primaryDialect": self.primary.dialect,
                    "secondaryDialect": self.secondary.dialect if self.secondary else None,
                    "counts": self.primary.get_table_counts(),
                },
            }
        parsed = _jload(row.get("bundle_json"), {})
        if not isinstance(parsed, dict):
            parsed = {}
        return {
            "deviceId": did,
            "revision": int(row.get("revision") or 0),
            "updatedAt": str(row.get("updated_at") or ""),
            "masterDb": parsed.get("masterDb"),
            "smartMeta": parsed.get("smartMeta"),
            "smartExam": parsed.get("smartExam"),
            "classicState": parsed.get("classicState"),
            "dbInfo": {
                "primaryDialect": self.primary.dialect,
                "secondaryDialect": self.secondary.dialect if self.secondary else None,
                "counts": self.primary.get_table_counts(),
            },
        }

    def save_device_bundle(
        self,
        device_id: str,
        bundle: Dict[str, Any],
        base_revision: Optional[int] = None,
        force: bool = False,
        explicit_reset: bool = False,
    ) -> Dict[str, Any]:
        did = sanitize_device_id(device_id)
        if not did:
            return self.save_full_bundle(
                bundle,
                base_revision=base_revision,
                force=force,
                explicit_reset=explicit_reset,
            )
        with self._write_lock:
            existing = self.primary.query_one(
                "SELECT revision, teacher_count, created_at, updated_at FROM device_states WHERE device_id = ?",
                (did,),
            )
            cur_rev = int(existing.get("revision") or 0) if existing else 0
            cur_teachers = int(existing.get("teacher_count") or 0) if existing else 0
            created_at = str(existing.get("created_at") or "") if existing else ""
            cur_updated_at = str(existing.get("updated_at") or "") if existing else ""

            incoming_teachers = (bundle.get("masterDb") or {}).get("teachers") or []
            if not force and not explicit_reset and cur_teachers > 0 and len(incoming_teachers) == 0:
                raise StateConflictError(
                    "EMPTY_OVERWRITE",
                    cur_rev,
                    cur_updated_at,
                    self.load_device_bundle(did),
                )

            if not force and base_revision is not None:
                try:
                    req_rev = int(base_revision)
                except (TypeError, ValueError):
                    req_rev = -1
                if req_rev < cur_rev:
                    raise StateConflictError(
                        "REVISION_CONFLICT",
                        cur_rev,
                        cur_updated_at,
                        self.load_device_bundle(did),
                    )

            new_rev = cur_rev + 1
            now = _now_iso()
            stored_payload = {
                "masterDb": bundle.get("masterDb"),
                "smartMeta": bundle.get("smartMeta"),
                "smartExam": bundle.get("smartExam"),
                "classicState": bundle.get("classicState"),
            }
            row_tuple = (
                did,
                new_rev,
                len(incoming_teachers),
                _jdump(stored_payload),
                created_at or now,
                now,
            )
            self.primary.upsert_rows("device_states", TABLE_COLUMNS["device_states"], "device_id", [row_tuple])
            secondary_ok = True
            secondary_err = ""
            if self.secondary is not None:
                try:
                    self.secondary.upsert_rows("device_states", TABLE_COLUMNS["device_states"], "device_id", [row_tuple])
                except Exception as exc:
                    secondary_ok = False
                    secondary_err = str(exc)

            return {
                "deviceId": did,
                "savedAt": now,
                "revision": new_rev,
                "teacherCount": len(incoming_teachers),
                "primaryDialect": self.primary.dialect,
                "secondaryDialect": self.secondary.dialect if self.secondary else None,
                "secondaryOk": secondary_ok,
                "secondaryError": secondary_err,
                "counts": self.primary.get_table_counts(),
            }

    # ------------------------------------------------------------------
    # BUNDLE LOAD (12 normalized tables -> masterDb, smartMeta, smartExam, classicState)
    # ------------------------------------------------------------------
    def _load_from(self, db: DatabaseAdapter) -> Dict[str, Any]:
        settings_rows = db.query_all("SELECT key_name, value_json FROM app_settings")
        settings: Dict[str, Any] = {r["key_name"]: _jload(r["value_json"], None) for r in settings_rows}

        teacher_rows = db.query_all("SELECT * FROM teachers ORDER BY code ASC, ten ASC")
        teachers: List[Dict[str, Any]] = []
        max_code_num = 0
        for r in teacher_rows:
            code = r.get("code") or ""
            if code.startswith("GV") and code[2:].isdigit():
                max_code_num = max(max_code_num, int(code[2:]))
            teachers.append(
                {
                    "id": r["id"],
                    "code": code,
                    "ho": r.get("ho") or "",
                    "ten": r.get("ten") or "",
                    "subject": r.get("subject") or "Khác",
                    "role": r.get("role") or "GT",
                    "category": r.get("category") or "Biên chế",
                    "healthLimited": bool(r.get("health_limited")),
                    "allowedRoomNames": _jload(r.get("allowed_room_names_json"), []),
                    "note": r.get("note") or "",
                    "createdAt": r.get("created_at") or _now_iso(),
                    "updatedAt": r.get("updated_at") or _now_iso(),
                }
            )

        master_meta = settings.get("master_meta") or {}
        next_code_num = max(int(master_meta.get("nextCodeNum") or 1), max_code_num + 1)
        master_db = {
            "version": 1,
            "nextCodeNum": next_code_num,
            "updatedAt": master_meta.get("updatedAt"),
            "teachers": teachers,
        }

        c_tpl_rows = db.query_all("SELECT * FROM council_templates ORDER BY updated_at DESC")
        council_templates = [
            {
                "id": r["id"],
                "name": r["name"],
                "examInfo": _jload(r.get("exam_info_json"), {}),
                "formConfig": _jload(r.get("form_config_json"), {}),
                "updatedAt": r.get("updated_at") or "",
            }
            for r in c_tpl_rows
        ]

        m_tpl_rows = db.query_all("SELECT * FROM matrix_templates ORDER BY updated_at DESC")
        matrix_templates = [
            {
                "id": r["id"],
                "name": r["name"],
                "filename": r.get("filename") or "",
                "columns": _jload(r.get("columns_json"), []),
                "rows": _jload(r.get("rows_json"), []),
                "updatedAt": r.get("updated_at") or "",
            }
            for r in m_tpl_rows
        ]

        hist_rows = db.query_all("SELECT snapshot_json FROM exam_history ORDER BY saved_at DESC")
        exam_history = [_jload(r.get("snapshot_json"), {}) for r in hist_rows if r.get("snapshot_json")]

        log_rows = db.query_all("SELECT * FROM activity_logs ORDER BY created_at DESC LIMIT 500")
        activity_log = [
            {
                "id": r["id"],
                "at": r.get("created_at") or "",
                "user": r.get("user_name") or "",
                "role": r.get("role") or "admin",
                "action": r.get("action") or "",
                "detail": r.get("detail") or "",
            }
            for r in log_rows
        ]

        smart_meta = {
            "version": 1,
            "councilTemplates": council_templates,
            "matrixTemplates": matrix_templates,
            "examHistory": exam_history,
            "activityLog": activity_log,
            "auth": settings.get("auth") or {"role": "admin", "userName": "Quản trị viên", "adminPin": ""},
            "aiSettings": settings.get("ai_settings") or {"geminiApiKey": ""},
        }

        active_exam_id = settings.get("active_exam_id")
        exam_row = None
        if active_exam_id:
            exam_row = db.query_one("SELECT * FROM exams WHERE id = ?", (active_exam_id,))
        if not exam_row:
            exam_row = db.query_one("SELECT * FROM exams ORDER BY updated_at DESC LIMIT 1")

        smart_exam: Optional[Dict[str, Any]] = None
        if exam_row:
            eid = exam_row["id"]
            shift_rows = db.query_all("SELECT * FROM exam_shifts WHERE exam_id = ? ORDER BY sort_order ASC", (eid,))
            shifts = [
                {
                    "id": s["id"],
                    "date": s.get("exam_date") or "",
                    "weekday": s.get("weekday") or "",
                    "periodOfDay": s.get("period_of_day") or "Sáng",
                    "subject": s.get("subject") or "",
                    "grade": s.get("grade") or "",
                    "startTime": s.get("start_time") or "",
                    "endTime": s.get("end_time") or "",
                    "roomCount": int(s.get("room_count") or 1),
                    "roomList": _jload(s.get("room_list_json"), []),
                    "note": s.get("note") or "",
                    "source": s.get("source") or "manual",
                    "confirmed": bool(s.get("confirmed")),
                }
                for s in shift_rows
            ]

            assign_rows = db.query_all("SELECT * FROM shift_assignments WHERE exam_id = ? ORDER BY slot_index ASC", (eid,))
            assignment_shifts: Dict[str, Any] = {}
            has_any_assignment = bool(assign_rows or exam_row.get("assignment_generated_at"))
            for ar in assign_rows:
                sid = ar["shift_id"]
                sa = assignment_shifts.setdefault(
                    sid,
                    {"rooms": {}, "reserves": [], "vp": [], "gs": [], "notes": {}},
                )
                atype = ar.get("assignment_type") or "room"
                t_id = ar.get("teacher_id") or None
                slot_idx = int(ar.get("slot_index") or 0)
                rm_name = ar.get("room_name") or ""
                note = ar.get("note") or ""

                if atype == "room" and rm_name:
                    arr = sa["rooms"].setdefault(rm_name, [])
                    while len(arr) <= slot_idx:
                        arr.append(None)
                    arr[slot_idx] = t_id
                    if note:
                        sa["notes"][f"{rm_name}|{slot_idx}"] = note
                elif atype == "reserve":
                    while len(sa["reserves"]) <= slot_idx:
                        sa["reserves"].append(None)
                    sa["reserves"][slot_idx] = t_id
                    if note:
                        sa["notes"][f"res|{slot_idx}"] = note
                elif atype == "vp" and t_id:
                    sa["vp"].append(t_id)
                elif atype == "gs" and t_id:
                    sa["gs"].append(t_id)

            # Ensure confirmed shifts with generated assignment have all room entries
            filter_cfg = _jload(exam_row.get("filter_config_json"), {})
            ppr = max(1, int(filter_cfg.get("proctorsPerRoom") or 2))
            for sa in assignment_shifts.values():
                sa["reserves"] = [x for x in sa["reserves"] if x]
                for rm_k, slots in sa["rooms"].items():
                    while len(slots) < ppr:
                        slots.append(None)

            assignment_obj = (
                {
                    "generatedAt": exam_row.get("assignment_generated_at") or _now_iso(),
                    "seed": exam_row.get("assignment_seed") or 1001,
                    "shifts": assignment_shifts,
                }
                if has_any_assignment
                else None
            )

            plan_rows = db.query_all("SELECT * FROM assignment_plans WHERE exam_id = ? ORDER BY saved_at ASC", (eid,))
            plans = [
                {
                    "id": p["id"],
                    "name": p["name"],
                    "note": p.get("note") or "",
                    "savedBy": p.get("saved_by") or "",
                    "savedAt": p.get("saved_at") or "",
                    "assignment": _jload(p.get("assignment_json"), {}),
                    "summary": _jload(p.get("summary_json"), {}),
                }
                for p in plan_rows
            ]

            adj_rows = db.query_all("SELECT * FROM assignment_adjustments WHERE exam_id = ? ORDER BY created_at DESC", (eid,))
            adjustments = [
                {
                    "id": a["id"],
                    "at": a.get("created_at") or "",
                    "user": a.get("user_name") or "",
                    "role": a.get("role") or "admin",
                    "shiftId": a.get("shift_id") or "",
                    "detail": a.get("detail") or "",
                }
                for a in adj_rows
            ]

            smart_exam = {
                "id": eid,
                "createdAt": exam_row.get("created_at") or _now_iso(),
                "updatedAt": exam_row.get("updated_at") or _now_iso(),
                "examInfo": _jload(exam_row.get("exam_info_json"), {}),
                "formConfig": _jload(exam_row.get("form_config_json"), {}),
                "scheduleImport": _jload(exam_row.get("schedule_import_json"), {}),
                "shifts": shifts,
                "shiftsConfirmed": bool(exam_row.get("shifts_confirmed")),
                "confirmedAt": exam_row.get("confirmed_at"),
                "matrixData": _jload(exam_row.get("matrix_data_json"), None),
                "manualMatchOverrides": _jload(exam_row.get("manual_match_overrides_json"), {}),
                "leaveData": _jload(exam_row.get("leave_data_json"), None),
                "leaveMatchOverrides": _jload(exam_row.get("leave_match_overrides_json"), {}),
                "filterConfig": filter_cfg,
                "filterResult": _jload(exam_row.get("filter_result_json"), None),
                "assignment": assignment_obj,
                "plans": plans,
                "finalized": {
                    "locked": bool(exam_row.get("locked")),
                    "lockedAt": exam_row.get("locked_at"),
                    "lockedBy": exam_row.get("locked_by"),
                    "historyId": exam_row.get("history_id"),
                },
                "adjustments": adjustments,
            }

        try:
            rev = int(settings.get("state_revision") or 0)
        except (TypeError, ValueError):
            rev = 0

        return {
            "revision": rev,
            "updatedAt": str(settings.get("state_updated_at") or ""),
            "masterDb": master_db,
            "smartMeta": smart_meta,
            "smartExam": smart_exam,
            "classicState": settings.get("classic_state"),
        }

    def load_full_bundle(self) -> Dict[str, Any]:
        bundle = self._load_from(self.primary)
        bundle["dbInfo"] = {
            "primaryDialect": self.primary.dialect,
            "secondaryDialect": self.secondary.dialect if self.secondary else None,
            "counts": self.primary.get_table_counts(),
        }
        return bundle

    # ------------------------------------------------------------------
    # BUNDLE SAVE (JS bundle -> 12 normalized SQL tables)
    # ------------------------------------------------------------------
    def _save_to(
        self,
        db: DatabaseAdapter,
        bundle: Dict[str, Any],
        new_revision: Optional[int] = None,
        saved_at: Optional[str] = None,
    ) -> None:
        now = saved_at or _now_iso()
        master_db = bundle.get("masterDb") or {}
        smart_meta = bundle.get("smartMeta") or {}
        smart_exam = bundle.get("smartExam")
        classic_state = bundle.get("classicState")

        # 1. app_settings
        settings_rows: List[Tuple[Any, ...]] = [
            ("master_meta", _jdump({"nextCodeNum": master_db.get("nextCodeNum", 1), "updatedAt": master_db.get("updatedAt") or now}), now),
            ("auth", _jdump(smart_meta.get("auth") or {"role": "admin", "userName": "Quản trị viên", "adminPin": ""}), now),
            ("ai_settings", _jdump(smart_meta.get("aiSettings") or {"geminiApiKey": ""}), now),
        ]
        if new_revision is not None:
            settings_rows.append(("state_revision", _jdump(int(new_revision)), now))
            settings_rows.append(("state_updated_at", _jdump(now), now))
        if smart_exam and smart_exam.get("id"):
            settings_rows.append(("active_exam_id", _jdump(smart_exam["id"]), now))
        if classic_state is not None:
            settings_rows.append(("classic_state", _jdump(classic_state), now))
        db.upsert_rows("app_settings", TABLE_COLUMNS["app_settings"], "key_name", settings_rows)

        # 2. teachers
        t_list = master_db.get("teachers") or []
        t_rows = []
        t_ids = []
        for t in t_list:
            tid = str(t.get("id") or "")
            if not tid:
                continue
            t_ids.append(tid)
            t_rows.append(
                (
                    tid,
                    t.get("code"),
                    t.get("ho") or "",
                    t.get("ten") or "",
                    t.get("subject") or "Khác",
                    t.get("role") or "GT",
                    t.get("category") or "Biên chế",
                    1 if t.get("healthLimited") else 0,
                    _jdump(t.get("allowedRoomNames") or []),
                    t.get("note") or "",
                    t.get("createdAt") or now,
                    t.get("updatedAt") or now,
                )
            )
        db.upsert_rows("teachers", TABLE_COLUMNS["teachers"], "id", t_rows)
        db.delete_not_in("teachers", "id", t_ids)

        # 3. council_templates
        ct_list = smart_meta.get("councilTemplates") or []
        ct_rows = [
            (
                str(c["id"]),
                c.get("name") or "Mẫu Hội đồng",
                _jdump(c.get("examInfo") or {}),
                _jdump(c.get("formConfig") or {}),
                c.get("updatedAt") or now,
            )
            for c in ct_list
            if c.get("id")
        ]
        db.upsert_rows("council_templates", TABLE_COLUMNS["council_templates"], "id", ct_rows)
        db.delete_not_in("council_templates", "id", [r[0] for r in ct_rows])

        # 4. matrix_templates
        mt_list = smart_meta.get("matrixTemplates") or []
        mt_rows = [
            (
                str(m["id"]),
                m.get("name") or "Mẫu ma trận",
                m.get("filename") or "",
                _jdump(m.get("columns") or []),
                _jdump(m.get("rows") or []),
                m.get("updatedAt") or now,
            )
            for m in mt_list
            if m.get("id")
        ]
        db.upsert_rows("matrix_templates", TABLE_COLUMNS["matrix_templates"], "id", mt_rows)
        db.delete_not_in("matrix_templates", "id", [r[0] for r in mt_rows])

        # 5. exams + child tables (shifts, assignments, plans, adjustments)
        if smart_exam and smart_exam.get("id"):
            eid = str(smart_exam["id"])
            info = smart_exam.get("examInfo") or {}
            fin = smart_exam.get("finalized") or {}
            assign = smart_exam.get("assignment")

            exam_row = (
                eid,
                info.get("examName") or "",
                info.get("councilName") or "",
                info.get("schoolYear") or "",
                info.get("startDate") or "",
                info.get("endDate") or "",
                "locked" if fin.get("locked") else "draft",
                1 if smart_exam.get("shiftsConfirmed") else 0,
                smart_exam.get("confirmedAt"),
                1 if fin.get("locked") else 0,
                fin.get("lockedAt"),
                fin.get("lockedBy"),
                fin.get("historyId"),
                _jdump(info),
                _jdump(smart_exam.get("formConfig") or {}),
                _jdump(smart_exam.get("scheduleImport") or {}),
                _jdump(smart_exam.get("filterConfig") or {}),
                _jdump(smart_exam.get("matrixData")) if smart_exam.get("matrixData") is not None else None,
                _jdump(smart_exam.get("manualMatchOverrides") or {}),
                _jdump(smart_exam.get("leaveData")) if smart_exam.get("leaveData") is not None else None,
                _jdump(smart_exam.get("leaveMatchOverrides") or {}),
                _jdump(smart_exam.get("filterResult")) if smart_exam.get("filterResult") is not None else None,
                assign.get("seed") if isinstance(assign, dict) else None,
                assign.get("generatedAt") if isinstance(assign, dict) else None,
                smart_exam.get("createdAt") or now,
                smart_exam.get("updatedAt") or now,
            )
            db.upsert_rows("exams", TABLE_COLUMNS["exams"], "id", [exam_row])

            # exam_shifts
            shifts = smart_exam.get("shifts") or []
            s_rows = []
            s_ids = []
            for idx, s in enumerate(shifts):
                sid = str(s.get("id") or "")
                if not sid:
                    continue
                s_ids.append(sid)
                s_rows.append(
                    (
                        sid,
                        eid,
                        idx,
                        s.get("date") or "",
                        s.get("weekday") or "",
                        s.get("periodOfDay") or "Sáng",
                        s.get("subject") or "",
                        s.get("grade") or "",
                        s.get("startTime") or "",
                        s.get("endTime") or "",
                        int(s.get("roomCount") or len(s.get("roomList") or []) or 1),
                        _jdump(s.get("roomList") or []),
                        s.get("note") or "",
                        s.get("source") or "manual",
                        1 if s.get("confirmed") else 0,
                        now,
                    )
                )
            db.upsert_rows("exam_shifts", TABLE_COLUMNS["exam_shifts"], "id", s_rows)
            db.delete_not_in("exam_shifts", "id", s_ids, "exam_id = ?", (eid,))

            # shift_assignments
            sa_rows: List[Tuple[Any, ...]] = []
            sa_ids: List[str] = []
            s_id_set = set(s_ids)
            if isinstance(assign, dict) and isinstance(assign.get("shifts"), dict):
                for sid, sa_obj in assign["shifts"].items():
                    if sid not in s_id_set or not isinstance(sa_obj, dict):
                        continue
                    notes_map = sa_obj.get("notes") or {}
                    for rm_name, slot_list in (sa_obj.get("rooms") or {}).items():
                        for slot_idx, tid in enumerate(slot_list or []):
                            n_val = notes_map.get(f"{rm_name}|{slot_idx}", "")
                            if not tid and not n_val:
                                continue
                            aid = _assign_row_id(eid, sid, "room", str(rm_name), slot_idx)
                            sa_ids.append(aid)
                            sa_rows.append((aid, eid, sid, tid or "", "room", str(rm_name), slot_idx, n_val, now))
                    for slot_idx, tid in enumerate(sa_obj.get("reserves") or []):
                        n_val = notes_map.get(f"res|{slot_idx}", "")
                        if not tid and not n_val:
                            continue
                        aid = _assign_row_id(eid, sid, "reserve", "Dự phòng", slot_idx)
                        sa_ids.append(aid)
                        sa_rows.append((aid, eid, sid, tid or "", "reserve", "Dự phòng", slot_idx, n_val, now))
                    for slot_idx, tid in enumerate(sa_obj.get("vp") or []):
                        if not tid:
                            continue
                        aid = _assign_row_id(eid, sid, "vp", "VP", slot_idx)
                        sa_ids.append(aid)
                        sa_rows.append((aid, eid, sid, tid, "vp", "VP", slot_idx, "", now))
                    for slot_idx, tid in enumerate(sa_obj.get("gs") or []):
                        if not tid:
                            continue
                        aid = _assign_row_id(eid, sid, "gs", "GS", slot_idx)
                        sa_ids.append(aid)
                        sa_rows.append((aid, eid, sid, tid, "gs", "GS", slot_idx, "", now))

            db.upsert_rows("shift_assignments", TABLE_COLUMNS["shift_assignments"], "id", sa_rows)
            db.delete_not_in("shift_assignments", "id", sa_ids, "exam_id = ?", (eid,))

            # assignment_plans
            plans = smart_exam.get("plans") or []
            p_rows = [
                (
                    str(p["id"]),
                    eid,
                    p.get("name") or "",
                    p.get("note") or "",
                    p.get("savedBy") or "",
                    _jdump(p.get("assignment") or {}),
                    _jdump(p.get("summary") or {}),
                    p.get("savedAt") or now,
                    now,
                )
                for p in plans
                if p.get("id")
            ]
            db.upsert_rows("assignment_plans", TABLE_COLUMNS["assignment_plans"], "id", p_rows)
            db.delete_not_in("assignment_plans", "id", [r[0] for r in p_rows], "exam_id = ?", (eid,))

            # assignment_adjustments
            adjs = smart_exam.get("adjustments") or []
            a_rows = [
                (
                    str(a["id"]),
                    eid,
                    a.get("shiftId") or "",
                    a.get("user") or "",
                    a.get("role") or "",
                    a.get("detail") or "",
                    a.get("at") or now,
                    now,
                )
                for a in adjs
                if a.get("id")
            ]
            db.upsert_rows("assignment_adjustments", TABLE_COLUMNS["assignment_adjustments"], "id", a_rows)
            db.delete_not_in("assignment_adjustments", "id", [r[0] for r in a_rows], "exam_id = ?", (eid,))

        # 6. exam_history (immutable archive; admin deletion respected)
        hist_list = smart_meta.get("examHistory") or []
        h_rows = []
        h_ids = []
        for h in hist_list:
            hid = str(h.get("id") or "")
            if not hid:
                continue
            h_ids.append(hid)
            h_info = h.get("examInfo") or {}
            h_rows.append(
                (
                    hid,
                    h.get("examId") or "",
                    h_info.get("examName") or "",
                    h_info.get("councilName") or "",
                    h_info.get("schoolYear") or "",
                    h.get("savedBy") or "",
                    h.get("role") or "",
                    h.get("reason") or "",
                    1 if h.get("locked") else 0,
                    _jdump(h),
                    h.get("savedAt") or now,
                    h.get("savedAt") or now,
                )
            )
        db.upsert_rows("exam_history", TABLE_COLUMNS["exam_history"], "id", h_rows)
        db.delete_not_in("exam_history", "id", h_ids)

        # 7. activity_logs (cap at 500)
        logs = (smart_meta.get("activityLog") or [])[:500]
        l_rows = [
            (
                str(l["id"]),
                l.get("user") or "",
                l.get("role") or "",
                l.get("action") or "",
                l.get("detail") or "",
                l.get("at") or now,
                l.get("at") or now,
            )
            for l in logs
            if l.get("id")
        ]
        db.upsert_rows("activity_logs", TABLE_COLUMNS["activity_logs"], "id", l_rows)
        db.delete_not_in("activity_logs", "id", [r[0] for r in l_rows])

    def save_full_bundle(
        self,
        bundle: Dict[str, Any],
        base_revision: Optional[int] = None,
        force: bool = False,
        explicit_reset: bool = False,
    ) -> Dict[str, Any]:
        with self._write_lock:
            cur_info = self.get_revision_info()
            cur_rev = cur_info["revision"]
            cur_teachers = cur_info["teacherCount"]
            incoming_teachers = (bundle.get("masterDb") or {}).get("teachers") or []

            if not force and not explicit_reset and cur_teachers > 0 and len(incoming_teachers) == 0:
                raise StateConflictError(
                    "EMPTY_OVERWRITE",
                    cur_rev,
                    cur_info["updatedAt"],
                    self.load_full_bundle(),
                )

            if not force and base_revision is not None:
                try:
                    req_rev = int(base_revision)
                except (TypeError, ValueError):
                    req_rev = -1
                if req_rev < cur_rev:
                    raise StateConflictError(
                        "REVISION_CONFLICT",
                        cur_rev,
                        cur_info["updatedAt"],
                        self.load_full_bundle(),
                    )

            new_rev = cur_rev + 1
            now = _now_iso()
            self._save_to(self.primary, bundle, new_revision=new_rev, saved_at=now)
            secondary_ok = True
            secondary_err = ""
            if self.secondary is not None:
                try:
                    self._save_to(self.secondary, bundle, new_revision=new_rev, saved_at=now)
                except Exception as exc:
                    secondary_ok = False
                    secondary_err = str(exc)
            return {
                "savedAt": now,
                "revision": new_rev,
                "primaryDialect": self.primary.dialect,
                "secondaryDialect": self.secondary.dialect if self.secondary else None,
                "secondaryOk": secondary_ok,
                "secondaryError": secondary_err,
                "counts": self.primary.get_table_counts(),
            }

    # ------------------------------------------------------------------
    # DIRECT TEACHER REST HELPERS & ROW-LEVEL SYNC HELPERS
    # ------------------------------------------------------------------
    def list_teachers(self, role: str = "", category: str = "") -> List[Dict[str, Any]]:
        clauses = []
        params: List[Any] = []
        if role:
            clauses.append("role = ?")
            params.append(role)
        if category:
            clauses.append("category = ?")
            params.append(category)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        return self.primary.query_all(f"SELECT * FROM teachers{where} ORDER BY code ASC, ten ASC", params)

    def upsert_teacher(self, record: Dict[str, Any]) -> Dict[str, Any]:
        with self._write_lock:
            now = _now_iso()
            tid = str(record.get("id") or f"mt_{hashlib.sha1(now.encode()).hexdigest()[:10]}")
            row = (
                tid,
                record.get("code"),
                record.get("ho") or "",
                record.get("ten") or "",
                record.get("subject") or "Khác",
                record.get("role") or "GT",
                record.get("category") or "Biên chế",
                1 if record.get("healthLimited") else 0,
                _jdump(record.get("allowedRoomNames") or []),
                record.get("note") or "",
                record.get("createdAt") or now,
                now,
            )
            new_rev = self.get_revision_info()["revision"] + 1
            for db in [d for d in (self.primary, self.secondary) if d is not None]:
                db.upsert_rows("teachers", TABLE_COLUMNS["teachers"], "id", [row])
                self._bump_revision_on(db, new_rev, now)
            return {"id": tid, "updatedAt": now, "revision": new_rev}

    def delete_teacher(self, teacher_id: str) -> int:
        with self._write_lock:
            now = _now_iso()
            deleted = self.primary.execute("DELETE FROM teachers WHERE id = ?", (teacher_id,))
            new_rev = self.get_revision_info()["revision"] + 1
            self._bump_revision_on(self.primary, new_rev, now)
            if self.secondary is not None:
                try:
                    self.secondary.execute("DELETE FROM teachers WHERE id = ?", (teacher_id,))
                    self._bump_revision_on(self.secondary, new_rev, now)
                except Exception:
                    pass
            return deleted

    def export_raw_tables(self) -> Dict[str, List[Dict[str, Any]]]:
        return self.primary.export_all_tables(SYNC_TABLE_ORDER)

    def merge_raw_tables(self, incoming_tables: Dict[str, List[Dict[str, Any]]], overwrite: bool = False) -> Dict[str, Any]:
        """
        Merges incoming table rows into primary (and secondary) by comparing `updated_at`.
        If overwrite=True, replaces each table with incoming rows (used for explicit push/pull overwrite).
        """
        targets = [d for d in (self.primary, self.secondary) if d is not None]
        merged_counts: Dict[str, int] = {}

        for db in targets:
            existing = db.export_all_tables(SYNC_TABLE_ORDER)
            for tbl in SYNC_TABLE_ORDER:
                cols = TABLE_COLUMNS[tbl]
                pk_col = TABLE_PRIMARY_KEY[tbl]
                inc_rows = incoming_tables.get(tbl) or []
                if overwrite:
                    to_write = [tuple(r.get(c) for c in cols) for r in inc_rows if r.get(pk_col) is not None]
                    db.upsert_rows(tbl, cols, pk_col, to_write)
                    db.delete_not_in(tbl, pk_col, [str(r[cols.index(pk_col)]) for r in to_write])
                    merged_counts[tbl] = len(to_write)
                    continue

                ex_by_pk = {str(r[pk_col]): r for r in existing.get(tbl, [])}
                to_upsert: List[Tuple[Any, ...]] = []
                for r in inc_rows:
                    pk_val = r.get(pk_col)
                    if pk_val is None:
                        continue
                    pk_str = str(pk_val)
                    cur_r = ex_by_pk.get(pk_str)
                    inc_ts = str(r.get("updated_at") or "")
                    cur_ts = str(cur_r.get("updated_at") or "") if cur_r else ""
                    if cur_r is None or inc_ts > cur_ts:
                        to_upsert.append(tuple(r.get(c) for c in cols))
                if to_upsert:
                    db.upsert_rows(tbl, cols, pk_col, to_upsert)
                merged_counts[tbl] = merged_counts.get(tbl, 0) + len(to_upsert)

        return {"mergedAt": _now_iso(), "counts": merged_counts}

    def record_sync_metadata(self, sync_key: str, direction: str, status: str, summary: Dict[str, Any]) -> None:
        now = _now_iso()
        row = (sync_key, now, direction, status, _jdump(summary), now)
        for db in [d for d in (self.primary, self.secondary) if d is not None]:
            try:
                db.upsert_rows("sync_metadata", TABLE_COLUMNS["sync_metadata"], "sync_key", [row])
            except Exception as exc:
                import sys
                sys.stderr.write(f"[db] record_sync_metadata warning ({db.dialect}): {exc}\n")

    def get_stats(self) -> Dict[str, Any]:
        primary_ok, primary_msg = self.primary.ping()
        secondary_ok = None
        secondary_msg = ""
        if self.secondary is not None:
            secondary_ok, secondary_msg = self.secondary.ping()
        sync_rows = self.primary.query_all("SELECT * FROM sync_metadata ORDER BY updated_at DESC")
        return {
            "primaryDialect": self.primary.dialect,
            "primaryOk": primary_ok,
            "primaryMessage": primary_msg,
            "sqlitePath": str(getattr(self.primary, "db_path", "") or getattr(self.secondary, "db_path", "") or ""),
            "secondaryDialect": self.secondary.dialect if self.secondary else None,
            "secondaryOk": secondary_ok,
            "secondaryMessage": secondary_msg,
            "counts": self.primary.get_table_counts(),
            "syncHistory": [
                {
                    "syncKey": r["sync_key"],
                    "lastSyncAt": r.get("last_sync_at"),
                    "direction": r.get("direction"),
                    "status": r.get("status"),
                    "summary": _jload(r.get("summary_json"), {}),
                }
                for r in sync_rows
            ],
        }
