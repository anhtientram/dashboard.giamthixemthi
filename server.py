#!/usr/bin/env python3
"""
server.py
Zero-dependency HTTP server + REST API bridging Static Frontend <-> Normalized SQLite + MySQL (Wasmer Edge).
Run locally:  python3 server.py
"""

from __future__ import annotations

import json
import os
import sys
import urllib.parse
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Tuple

APP_DIR = Path(__file__).resolve().parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

from db.adapters import DatabaseAdapter, MySQLAdapter, SQLiteAdapter, create_adapters
from db.config import load_db_config
from db.repository import ExamRepository, StateConflictError, sanitize_device_id
from db.sync import sync_direct, sync_with_remote_wasmer

CONFIG: Dict[str, Any] = {}
PRIMARY_DB: DatabaseAdapter | None = None
SECONDARY_DB: DatabaseAdapter | None = None
DB_WARNING: str | None = None
REPO: ExamRepository | None = None


def init_app(force: bool = False) -> None:
    global CONFIG, PRIMARY_DB, SECONDARY_DB, DB_WARNING, REPO
    if REPO is not None and not force:
        return
    CONFIG = load_db_config(APP_DIR)
    PRIMARY_DB, SECONDARY_DB, DB_WARNING = create_adapters(CONFIG)
    REPO = ExamRepository(PRIMARY_DB, SECONDARY_DB)

BLOCKED_PREFIXES = ("/data", "/db", "/database", "/.git", "/.env")
BLOCKED_SUFFIXES = (".db", ".db-wal", ".db-shm", ".py", ".pyc", ".sql", ".toml", ".yaml", ".yml", ".env")


class ExamServerHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(APP_DIR), **kwargs)

    def log_message(self, fmt: str, *args: Any) -> None:
        if os.environ.get("QUIET_LOGS") == "1":
            return
        sys.stderr.write(f"[server] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, payload: Dict[str, Any], status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_bytes(self, data: bytes, filename: str, content_type: str) -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _check_sync_auth(self, query: Dict[str, list[str]]) -> bool:
        expected = str(CONFIG.get("sync_token") or "")
        if not expected:
            return True
        provided = self.headers.get("X-Sync-Token", "") or (query.get("token", [""])[0])
        return provided == expected

    def _is_blocked_static_path(self, req_path: str) -> bool:
        clean = urllib.parse.unquote(req_path.split("?", 1)[0]).lower()
        for pref in BLOCKED_PREFIXES:
            if clean == pref or clean.startswith(pref + "/"):
                return True
        if clean.endswith(BLOCKED_SUFFIXES):
            return True
        return False

    def _extract_device_id(self, query: Dict[str, list[str]], body: Dict[str, Any] | None = None) -> str:
        raw = (
            self.headers.get("X-Device-Id", "")
            or (query.get("deviceId", [""])[0] if query else "")
            or (body.get("deviceId", "") if isinstance(body, dict) else "")
        )
        return sanitize_device_id(raw)

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Sync-Token, X-Device-Id")
        self.end_headers()

    def do_GET(self) -> None:
        if REPO is None:
            init_app()
        assert REPO is not None and PRIMARY_DB is not None
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/api/health":
            stats = REPO.get_stats()
            self._send_json(
                {
                    "ok": True,
                    "mode": CONFIG["mode"],
                    "dbBackend": PRIMARY_DB.dialect,
                    "dbDescription": PRIMARY_DB.describe(),
                    "warning": DB_WARNING,
                    "hasMysqlEnv": CONFIG["has_mysql_env"],
                    **stats,
                }
            )
            return

        if path == "/api/state/version":
            try:
                did = self._extract_device_id(query)
                info = REPO.get_device_revision_info(did) if did else REPO.get_revision_info()
                self._send_json({"ok": True, **info})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 500)
            return

        if path == "/api/state/load":
            try:
                did = self._extract_device_id(query)
                bundle = REPO.load_device_bundle(did) if did else REPO.load_full_bundle()
                self._send_json({"ok": True, "bundle": bundle})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 500)
            return

        if path == "/api/teachers":
            role = query.get("role", [""])[0]
            cat = query.get("category", [""])[0]
            rows = REPO.list_teachers(role=role, category=cat)
            self._send_json({"ok": True, "teachers": rows})
            return

        if path == "/api/db/stats":
            self._send_json(
                {
                    "ok": True,
                    "mode": CONFIG["mode"],
                    "dbBackend": PRIMARY_DB.dialect,
                    "dbDescription": PRIMARY_DB.describe(),
                    "warning": DB_WARNING,
                    **REPO.get_stats(),
                }
            )
            return

        if path == "/api/db/dump-sql":
            dialect = query.get("dialect", ["mysql"])[0]
            sql_text = PRIMARY_DB.dump_sql(dialect)
            fname = f"giam_thi_{'mysql' if dialect == 'mysql' else 'sqlite'}.sql"
            self._send_bytes(sql_text.encode("utf-8"), fname, "application/sql; charset=utf-8")
            return

        if path == "/api/db/download-sqlite":
            sqlite_ad = (
                PRIMARY_DB if isinstance(PRIMARY_DB, SQLiteAdapter)
                else SECONDARY_DB if isinstance(SECONDARY_DB, SQLiteAdapter)
                else None
            )
            if sqlite_ad is not None:
                data = sqlite_ad.export_sqlite_bytes()
                self._send_bytes(data, "giam_thi.db", "application/x-sqlite3")
                return
            tmp_sqlite = Path("/tmp/giam_thi_export.db")
            if tmp_sqlite.exists():
                tmp_sqlite.unlink()
            temp_ad = SQLiteAdapter(tmp_sqlite, APP_DIR / "database")
            ExamRepository(temp_ad).merge_raw_tables(REPO.export_raw_tables(), overwrite=True)
            data = temp_ad.export_sqlite_bytes()
            temp_ad.close()
            if tmp_sqlite.exists():
                tmp_sqlite.unlink()
            self._send_bytes(data, "giam_thi.db", "application/x-sqlite3")
            return

        if path == "/api/db/sync-bundle":
            if not self._check_sync_auth(query):
                self._send_json({"ok": False, "error": "Sai hoặc thiếu X-Sync-Token."}, 401)
                return
            self._send_json(
                {
                    "ok": True,
                    "dialect": PRIMARY_DB.dialect,
                    "counts": PRIMARY_DB.get_table_counts(),
                    "tables": REPO.export_raw_tables(),
                }
            )
            return

        if path.startswith("/api/"):
            self._send_json({"ok": False, "error": f"Không tìm thấy endpoint {path}"}, 404)
            return

        if self._is_blocked_static_path(path):
            self.send_error(HTTPStatus.FORBIDDEN, "Truy cap bi tu choi")
            return

        super().do_GET()

    def do_POST(self) -> None:
        if REPO is None:
            init_app()
        assert REPO is not None and PRIMARY_DB is not None
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        try:
            body = self._read_json_body()
        except Exception as exc:
            self._send_json({"ok": False, "error": f"JSON không hợp lệ: {exc}"}, 400)
            return

        if path == "/api/state/save":
            try:
                did = self._extract_device_id(query, body)
                base_revision = body.get("baseRevision")
                force = bool(body.get("force", False))
                explicit_reset = bool(body.get("explicitReset", False))
                if did:
                    res = REPO.save_device_bundle(
                        did,
                        body,
                        base_revision=base_revision,
                        force=force,
                        explicit_reset=explicit_reset,
                    )
                else:
                    res = REPO.save_full_bundle(
                        body,
                        base_revision=base_revision,
                        force=force,
                        explicit_reset=explicit_reset,
                    )
                self._send_json({"ok": True, **res})
            except StateConflictError as conflict:
                self._send_json(
                    {
                        "ok": False,
                        "conflict": True,
                        "reason": conflict.reason,
                        "serverRevision": conflict.server_revision,
                        "serverUpdatedAt": conflict.server_updated_at,
                        "bundle": conflict.bundle,
                    },
                    409,
                )
            except Exception as exc:
                import traceback
                traceback.print_exc(file=sys.stderr)
                self._send_json({"ok": False, "error": str(exc)}, 500)
            return

        if path == "/api/teachers":
            try:
                res = REPO.upsert_teacher(body)
                self._send_json({"ok": True, **res})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 400)
            return

        if path == "/api/db/sync":
            if not CONFIG.get("has_mysql_env"):
                self._send_json({"ok": False, "error": "Chưa cấu hình biến môi trường MySQL (DB_HOST, DB_NAME, DB_USERNAME)."}, 400)
                return
            try:
                direction = str(body.get("direction") or "bidirectional")
                sqlite_ad = (
                    PRIMARY_DB if isinstance(PRIMARY_DB, SQLiteAdapter)
                    else SECONDARY_DB if isinstance(SECONDARY_DB, SQLiteAdapter)
                    else SQLiteAdapter(
                        CONFIG["sqlite_path"],
                        CONFIG["schema_dir"],
                        journal_mode=str(CONFIG.get("sqlite_journal_mode") or ""),
                    )  # type: ignore[arg-type]
                )
                mysql_ad = (
                    PRIMARY_DB if isinstance(PRIMARY_DB, MySQLAdapter)
                    else MySQLAdapter(CONFIG["mysql"], CONFIG["schema_dir"])  # type: ignore[arg-type]
                )
                summary = sync_direct(sqlite_ad, mysql_ad, direction)
                self._send_json({"ok": True, "summary": summary, "counts": REPO.primary.get_table_counts()})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 500)
            return

        if path == "/api/db/sync-bundle":
            if not self._check_sync_auth(query):
                self._send_json({"ok": False, "error": "Sai hoặc thiếu X-Sync-Token."}, 401)
                return
            try:
                tables = body.get("tables") or {}
                overwrite = bool(body.get("overwrite"))
                merged = REPO.merge_raw_tables(tables, overwrite=overwrite)
                REPO.record_sync_metadata("remote_inbound", "push" if overwrite else "bidirectional", "ok", merged)
                self._send_json({"ok": True, "merged": merged, "counts": PRIMARY_DB.get_table_counts()})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 500)
            return

        if path == "/api/db/remote-sync":
            remote_url = str(body.get("remoteUrl") or "").strip()
            sync_token = str(body.get("syncToken") or CONFIG.get("sync_token") or "")
            direction = str(body.get("direction") or "bidirectional")
            try:
                summary = sync_with_remote_wasmer(REPO, remote_url, sync_token, direction)
                bundle = REPO.load_full_bundle()
                self._send_json({"ok": True, "summary": summary, "bundle": bundle})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 500)
            return

        if path == "/api/db/restore":
            try:
                bundle = {
                    "masterDb": body.get("masterDb"),
                    "smartMeta": body.get("smartMeta"),
                    "smartExam": body.get("smartExam"),
                    "classicState": body.get("classicState"),
                }
                res = REPO.save_full_bundle(bundle)
                self._send_json({"ok": True, **res})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 500)
            return

        self._send_json({"ok": False, "error": f"Không tìm thấy endpoint {path}"}, 404)

    def do_DELETE(self) -> None:
        if REPO is None:
            init_app()
        assert REPO is not None
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path.startswith("/api/teachers/"):
            tid = urllib.parse.unquote(path.split("/api/teachers/", 1)[1]).strip("/")
            deleted = REPO.delete_teacher(tid)
            self._send_json({"ok": True, "deleted": deleted})
            return
        self._send_json({"ok": False, "error": f"Không tìm thấy endpoint {path}"}, 404)


def main() -> None:
    init_app()
    assert PRIMARY_DB is not None
    host = str(CONFIG.get("host") or "0.0.0.0")
    port = int(CONFIG.get("port") or 8765)
    ThreadingHTTPServer.allow_reuse_address = True
    httpd = ThreadingHTTPServer((host, port), ExamServerHandler)
    print("============================================================")
    print("  ỨNG DỤNG XẾP GIÁM THỊ COI THI THÔNG MINH")
    print(f"  Địa chỉ máy chủ: http://{host}:{port}")
    print(f"  Cơ sở dữ liệu:   {PRIMARY_DB.describe()}")
    print(f"  Chế độ DB:       {CONFIG['mode']} (primary={PRIMARY_DB.dialect})")
    if DB_WARNING:
        print(f"  Cảnh báo:        {DB_WARNING}")
    print("============================================================")
    sys.stdout.flush()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server...")
    finally:
        httpd.server_close()


run_server = main


if __name__ == "__main__":
    main()
