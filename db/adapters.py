# db/adapters.py
"""Database adapters providing a unified API over SQLite (local) and MySQL / TiDB Cloud (Wasmer Edge)."""

from __future__ import annotations

import contextlib
import os
import queue
import re
import sqlite3
import ssl
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterable, Iterator, List, Optional, Sequence, Tuple

TABLE_COLUMNS: Dict[str, Tuple[str, ...]] = {
    "app_settings": ("key_name", "value_json", "updated_at"),
    "teachers": (
        "id",
        "code",
        "ho",
        "ten",
        "subject",
        "role",
        "category",
        "health_limited",
        "allowed_room_names_json",
        "note",
        "created_at",
        "updated_at",
    ),
    "council_templates": ("id", "name", "exam_info_json", "form_config_json", "updated_at"),
    "matrix_templates": ("id", "name", "filename", "columns_json", "rows_json", "updated_at"),
    "exams": (
        "id",
        "exam_name",
        "council_name",
        "school_year",
        "start_date",
        "end_date",
        "status",
        "shifts_confirmed",
        "confirmed_at",
        "locked",
        "locked_at",
        "locked_by",
        "history_id",
        "exam_info_json",
        "form_config_json",
        "schedule_import_json",
        "filter_config_json",
        "matrix_data_json",
        "manual_match_overrides_json",
        "leave_data_json",
        "leave_match_overrides_json",
        "filter_result_json",
        "assignment_seed",
        "assignment_generated_at",
        "created_at",
        "updated_at",
    ),
    "exam_shifts": (
        "id",
        "exam_id",
        "sort_order",
        "exam_date",
        "weekday",
        "period_of_day",
        "subject",
        "grade",
        "start_time",
        "end_time",
        "room_count",
        "room_list_json",
        "note",
        "source",
        "confirmed",
        "updated_at",
    ),
    "shift_assignments": (
        "id",
        "exam_id",
        "shift_id",
        "teacher_id",
        "assignment_type",
        "room_name",
        "slot_index",
        "note",
        "updated_at",
    ),
    "assignment_plans": (
        "id",
        "exam_id",
        "name",
        "note",
        "saved_by",
        "assignment_json",
        "summary_json",
        "saved_at",
        "updated_at",
    ),
    "assignment_adjustments": (
        "id",
        "exam_id",
        "shift_id",
        "user_name",
        "role",
        "detail",
        "created_at",
        "updated_at",
    ),
    "exam_history": (
        "id",
        "exam_id",
        "exam_name",
        "council_name",
        "school_year",
        "saved_by",
        "role",
        "reason",
        "locked",
        "snapshot_json",
        "saved_at",
        "updated_at",
    ),
    "activity_logs": ("id", "user_name", "role", "action", "detail", "created_at", "updated_at"),
    "sync_metadata": ("sync_key", "last_sync_at", "direction", "status", "summary_json", "updated_at"),
    "device_states": ("device_id", "revision", "teacher_count", "bundle_json", "created_at", "updated_at"),
}

TABLE_PRIMARY_KEY: Dict[str, str] = {
    "app_settings": "key_name",
    "teachers": "id",
    "council_templates": "id",
    "matrix_templates": "id",
    "exams": "id",
    "exam_shifts": "id",
    "shift_assignments": "id",
    "assignment_plans": "id",
    "assignment_adjustments": "id",
    "exam_history": "id",
    "activity_logs": "id",
    "sync_metadata": "sync_key",
    "device_states": "device_id",
}

SYNC_TABLE_ORDER: Tuple[str, ...] = (
    "app_settings",
    "teachers",
    "council_templates",
    "matrix_templates",
    "exams",
    "exam_shifts",
    "shift_assignments",
    "assignment_plans",
    "assignment_adjustments",
    "exam_history",
    "activity_logs",
    "device_states",
)

_CREATE_TABLE_RE = re.compile(
    r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([A-Za-z0-9_]+)`?",
    re.IGNORECASE,
)


class _NoOpLock:
    """Không cần khóa tiến trình khi chạy MySQL/TiDB pool để tối đa xử lý song song."""

    def __enter__(self) -> "_NoOpLock":
        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> bool:
        return False


def _sql_literal(val: Any) -> str:
    if val is None:
        return "NULL"
    if isinstance(val, bool):
        return "1" if val else "0"
    if isinstance(val, (int, float)):
        return str(val)
    text = str(val)
    escaped = (
        text.replace("\\", "\\\\")
        .replace("'", "''")
        .replace("\r", "\\r")
        .replace("\n", "\\n")
        .replace("\x00", "")
    )
    return f"'{escaped}'"


def _sqlite_literal(val: Any) -> str:
    if val is None:
        return "NULL"
    if isinstance(val, bool):
        return "1" if val else "0"
    if isinstance(val, (int, float)):
        return str(val)
    escaped = str(val).replace("'", "''")
    return f"'{escaped}'"


def _split_sql_statements(sql_text: str) -> List[str]:
    stmts: List[str] = []
    cur: List[str] = []
    for line in sql_text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("--"):
            continue
        cur.append(line)
        if stripped.endswith(";"):
            stmt = "\n".join(cur).strip()
            if stmt and not stmt.upper().startswith("PRAGMA"):
                stmts.append(stmt[:-1])
            cur = []
    if cur:
        tail = "\n".join(cur).strip()
        if tail and not tail.upper().startswith("PRAGMA"):
            stmts.append(tail.rstrip(";"))
    return stmts


def _translate_qmarks_to_mysql(sql: str, has_params: bool) -> str:
    """Chuyển placeholder '?' của SQLite sang '%s' của PyMySQL, giữ nguyên '?' trong chuỗi literal."""
    out: List[str] = []
    in_single = False
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if in_single:
            if ch == "'":
                if i + 1 < n and sql[i + 1] == "'":
                    out.append("''")
                    i += 2
                    continue
                in_single = False
                out.append(ch)
            elif ch == "%" and has_params:
                out.append("%%")
            else:
                out.append(ch)
        else:
            if ch == "'":
                in_single = True
                out.append(ch)
            elif ch == "?":
                out.append("%s")
            elif ch == "%" and has_params:
                out.append("%%")
            else:
                out.append(ch)
        i += 1
    return "".join(out)


def _should_use_mysql_ssl(host: str, ssl_mode: Any) -> bool:
    if isinstance(ssl_mode, bool):
        mode = "true" if ssl_mode else "false"
    else:
        mode = str(ssl_mode or "auto").strip().lower()
    if mode in ("1", "true", "yes", "on", "require", "required"):
        return True
    if mode in ("0", "false", "no", "off", "disable", "disabled"):
        return False
    return host.strip().lower() not in ("", "localhost", "127.0.0.1", "::1")


def _build_mysql_ssl_context(host: str, ssl_mode: Any, ssl_ca: str = "") -> Optional[ssl.SSLContext]:
    if not _should_use_mysql_ssl(host, ssl_mode):
        return None
    ca_path = str(ssl_ca or "").strip()
    if ca_path and os.path.isfile(ca_path):
        return ssl.create_default_context(cafile=ca_path)
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def _is_transient_mysql_error(exc: Exception) -> bool:
    transient_codes = {1205, 1213, 2003, 2006, 2013, 1040}
    args = getattr(exc, "args", ())
    if args and isinstance(args[0], int) and args[0] in transient_codes:
        return True
    msg = str(exc).lower()
    transient_phrases = (
        "lost connection",
        "gone away",
        "timed out",
        "timeout",
        "lock wait timeout",
        "deadlock",
        "connection reset",
        "broken pipe",
        "can't connect",
        "too many connections",
    )
    return any(p in msg for p in transient_phrases)


def _extract_create_table_name(stmt: str) -> Optional[str]:
    m = _CREATE_TABLE_RE.search(stmt)
    return m.group(1).lower() if m else None


class DatabaseAdapter:
    dialect: str = "base"

    def __init__(self, schema_dir: Path):
        self.schema_dir = Path(schema_dir)
        self.lock: Any = threading.RLock()

    def describe(self) -> str:
        return self.dialect

    def init_schema(self) -> None:
        raise NotImplementedError

    def query_all(self, sql: str, params: Sequence[Any] = ()) -> List[Dict[str, Any]]:
        raise NotImplementedError

    def query_one(self, sql: str, params: Sequence[Any] = ()) -> Optional[Dict[str, Any]]:
        rows = self.query_all(sql, params)
        return rows[0] if rows else None

    def execute(self, sql: str, params: Sequence[Any] = ()) -> int:
        raise NotImplementedError

    def upsert_rows(self, table: str, columns: Sequence[str], pk_col: str, rows: Sequence[Sequence[Any]]) -> int:
        raise NotImplementedError

    def delete_not_in(
        self,
        table: str,
        pk_col: str,
        keep_ids: Sequence[str],
        where_clause: str = "",
        where_params: Sequence[Any] = (),
    ) -> int:
        with self.lock:
            keep = list(keep_ids)
            if not keep:
                sql = f"DELETE FROM {table}" + (f" WHERE {where_clause}" if where_clause else "")
                return self.execute(sql, where_params)
            placeholders = ", ".join(["?"] * len(keep))
            cond = f"{pk_col} NOT IN ({placeholders})"
            if where_clause:
                cond = f"({where_clause}) AND {cond}"
            params = list(where_params) + keep
            return self.execute(f"DELETE FROM {table} WHERE {cond}", params)

    def get_table_counts(self) -> Dict[str, int]:
        counts: Dict[str, int] = {}
        with self.lock:
            for tbl in TABLE_COLUMNS:
                try:
                    row = self.query_one(f"SELECT COUNT(*) AS cnt FROM {tbl}")
                    counts[tbl] = int(row["cnt"]) if row else 0
                except Exception:
                    counts[tbl] = -1
        return counts

    def export_all_tables(self, tables: Iterable[str] = SYNC_TABLE_ORDER) -> Dict[str, List[Dict[str, Any]]]:
        data: Dict[str, List[Dict[str, Any]]] = {}
        with self.lock:
            for tbl in tables:
                cols = ", ".join(TABLE_COLUMNS[tbl])
                data[tbl] = self.query_all(f"SELECT {cols} FROM {tbl}")
        return data

    def dump_sql(self, target_dialect: str = "mysql") -> str:
        target = "mysql" if str(target_dialect).lower() == "mysql" else "sqlite"
        schema_file = self.schema_dir / f"schema.{target}.sql"
        schema_sql = schema_file.read_text(encoding="utf-8") if schema_file.is_file() else ""
        lines: List[str] = [
            f"-- Smart Invigilator Allocation SQL Dump (target: {target.upper()})",
            "",
        ]
        if target == "mysql":
            lines.extend(["SET NAMES utf8mb4;", "SET FOREIGN_KEY_CHECKS = 0;", ""])
        else:
            lines.extend(["PRAGMA foreign_keys = OFF;", "BEGIN TRANSACTION;", ""])

        if schema_sql:
            lines.append(schema_sql.strip())
            lines.append("")

        lit_fn = _sql_literal if target == "mysql" else _sqlite_literal
        all_tables = self.export_all_tables(TABLE_COLUMNS.keys())

        for tbl in TABLE_COLUMNS:
            cols = TABLE_COLUMNS[tbl]
            rows = all_tables.get(tbl, [])
            if not rows:
                continue
            lines.append(f"-- Data for {tbl} ({len(rows)} rows)")
            col_list = ", ".join(cols)
            for r in rows:
                vals = ", ".join(lit_fn(r.get(c)) for c in cols)
                if target == "mysql":
                    updates = ", ".join(f"{c}=VALUES({c})" for c in cols if c != TABLE_PRIMARY_KEY[tbl])
                    if updates:
                        lines.append(f"INSERT INTO {tbl} ({col_list}) VALUES ({vals}) ON DUPLICATE KEY UPDATE {updates};")
                    else:
                        lines.append(f"INSERT IGNORE INTO {tbl} ({col_list}) VALUES ({vals});")
                else:
                    lines.append(f"INSERT OR REPLACE INTO {tbl} ({col_list}) VALUES ({vals});")
            lines.append("")

        if target == "mysql":
            lines.append("SET FOREIGN_KEY_CHECKS = 1;")
        else:
            lines.extend(["COMMIT;", "PRAGMA foreign_keys = ON;"])
        return "\n".join(lines)

    def ping(self) -> Tuple[bool, str]:
        try:
            self.query_one("SELECT 1 AS ok")
            return True, "OK"
        except Exception as exc:
            return False, str(exc)

    def close(self) -> None:
        pass


class SQLiteAdapter(DatabaseAdapter):
    dialect = "sqlite"

    def __init__(self, db_path: Path, schema_dir: Path, journal_mode: str = ""):
        super().__init__(schema_dir)
        self.db_path = Path(db_path)
        self.journal_mode = str(journal_mode or "").strip().upper()
        self._conn: Optional[sqlite3.Connection] = None
        self._connect()
        self.init_schema()

    def describe(self) -> str:
        return f"SQLite ({self.db_path})"

    def _resolve_journal_mode(self) -> str:
        if self.journal_mode in ("DELETE", "TRUNCATE", "PERSIST", "MEMORY", "WAL", "OFF"):
            return self.journal_mode
        abs_path = os.path.abspath(str(self.db_path))
        if abs_path.startswith("/data") or abs_path.startswith("/tmp"):
            return "DELETE"
        return "WAL"

    def _connect(self) -> None:
        try:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.db_path), check_same_thread=False, timeout=15.0)
        except OSError:
            # Read-only container fallback (e.g., if data/ isn't writable)
            fallback = Path("/tmp") / self.db_path.name
            conn = sqlite3.connect(str(fallback), check_same_thread=False, timeout=15.0)
            self.db_path = fallback
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.execute("PRAGMA busy_timeout = 8000;")
        conn.execute("PRAGMA temp_store = MEMORY;")
        try:
            conn.execute(f"PRAGMA journal_mode = {self._resolve_journal_mode()};")
            conn.execute("PRAGMA synchronous = NORMAL;")
            conn.execute("PRAGMA cache_size = -8000;")
        except sqlite3.Error:
            pass
        self._conn = conn

    def init_schema(self) -> None:
        schema_path = self.schema_dir / "schema.sqlite.sql"
        sql_text = schema_path.read_text(encoding="utf-8")
        with self.lock:
            assert self._conn is not None
            self._conn.executescript(sql_text)
            cols = {r[1] for r in self._conn.execute("PRAGMA table_info(exams)").fetchall()}
            if "leave_data_json" not in cols:
                self._conn.execute("ALTER TABLE exams ADD COLUMN leave_data_json TEXT;")
            if "leave_match_overrides_json" not in cols:
                self._conn.execute("ALTER TABLE exams ADD COLUMN leave_match_overrides_json TEXT NOT NULL DEFAULT '{}';")
            self._conn.commit()

    def query_all(self, sql: str, params: Sequence[Any] = ()) -> List[Dict[str, Any]]:
        with self.lock:
            assert self._conn is not None
            cur = self._conn.execute(sql, tuple(params))
            return [dict(r) for r in cur.fetchall()]

    def execute(self, sql: str, params: Sequence[Any] = ()) -> int:
        with self.lock:
            assert self._conn is not None
            cur = self._conn.execute(sql, tuple(params))
            self._conn.commit()
            return cur.rowcount

    def upsert_rows(self, table: str, columns: Sequence[str], pk_col: str, rows: Sequence[Sequence[Any]]) -> int:
        if not rows:
            return 0
        cols_str = ", ".join(columns)
        placeholders = ", ".join(["?"] * len(columns))
        updates = ", ".join(f"{c}=excluded.{c}" for c in columns if c != pk_col)
        if updates:
            sql = f"INSERT INTO {table} ({cols_str}) VALUES ({placeholders}) ON CONFLICT({pk_col}) DO UPDATE SET {updates}"
        else:
            sql = f"INSERT OR IGNORE INTO {table} ({cols_str}) VALUES ({placeholders})"
        with self.lock:
            assert self._conn is not None
            cur = self._conn.executemany(sql, [tuple(r) for r in rows])
            self._conn.commit()
            return cur.rowcount

    def export_sqlite_bytes(self) -> bytes:
        import tempfile

        with self.lock:
            assert self._conn is not None
            self._conn.commit()
            with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tf:
                tmp_path = Path(tf.name)
            try:
                dst = sqlite3.connect(str(tmp_path))
                self._conn.backup(dst)
                dst.close()
                return tmp_path.read_bytes()
            finally:
                if tmp_path.exists():
                    tmp_path.unlink()

    def close(self) -> None:
        with self.lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None


class MySQLAdapter(DatabaseAdapter):
    dialect = "mysql"

    def __init__(self, mysql_cfg: Dict[str, Any], schema_dir: Path):
        super().__init__(schema_dir)
        self.lock = _NoOpLock()
        self.cfg = dict(mysql_cfg)
        self._driver_name = ""
        self._pool: "queue.LifoQueue[Any]" = queue.LifoQueue(maxsize=16)
        self._init_schema_lock = threading.RLock()
        # Verify initial connection and initialize schema with cold-start retry
        self.init_schema()

    def describe(self) -> str:
        host = str(self.cfg.get("host") or "")
        port = int(self.cfg.get("port") or 3306)
        db = str(self.cfg.get("database") or "")
        ssl_on = _should_use_mysql_ssl(host, self.cfg.get("ssl", "auto"))
        return f"MySQL/TiDB ({host}:{port}/{db}, ssl={'on' if ssl_on else 'off'})"

    def _open_raw_conn(self) -> Any:
        host = str(self.cfg["host"])
        port = int(self.cfg.get("port") or 3306)
        ssl_mode = self.cfg.get("ssl", "auto")
        ssl_ca = str(self.cfg.get("ssl_ca") or "")
        connect_timeout = int(self.cfg.get("connect_timeout") or 15)
        read_timeout = int(self.cfg.get("read_timeout") or 30)
        write_timeout = int(self.cfg.get("write_timeout") or 30)
        ssl_ctx = _build_mysql_ssl_context(host, ssl_mode, ssl_ca)

        try:
            import pymysql  # type: ignore
            import pymysql.cursors  # type: ignore

            self._driver_name = "pymysql"
            kwargs: Dict[str, Any] = {
                "host": host,
                "port": port,
                "user": self.cfg["user"],
                "password": self.cfg["password"],
                "database": self.cfg["database"],
                "charset": "utf8mb4",
                "cursorclass": pymysql.cursors.DictCursor,
                "autocommit": False,
                "connect_timeout": connect_timeout,
                "read_timeout": read_timeout,
                "write_timeout": write_timeout,
            }
            if ssl_ctx is not None:
                kwargs["ssl"] = ssl_ctx
            return pymysql.connect(**kwargs)
        except ImportError:
            pass

        try:
            import mysql.connector  # type: ignore

            self._driver_name = "mysql.connector"
            mc_kwargs: Dict[str, Any] = {
                "host": host,
                "port": port,
                "user": self.cfg["user"],
                "password": self.cfg["password"],
                "database": self.cfg["database"],
                "charset": "utf8mb4",
                "autocommit": False,
                "connection_timeout": connect_timeout,
            }
            if ssl_ctx is not None:
                mc_kwargs["ssl_disabled"] = False
                if ssl_ca and os.path.isfile(ssl_ca):
                    mc_kwargs["ssl_ca"] = ssl_ca
            else:
                mc_kwargs["ssl_disabled"] = True
            return mysql.connector.connect(**mc_kwargs)
        except ImportError as exc:
            raise RuntimeError(
                "Chưa cài driver MySQL cho Python (cần PyMySQL>=1.1.0 trong requirements.txt hoặc pip install PyMySQL)."
            ) from exc

    def _acquire_raw_conn(self) -> Any:
        while True:
            try:
                raw = self._pool.get_nowait()
            except queue.Empty:
                break
            try:
                if self._driver_name == "pymysql":
                    raw.ping(reconnect=True)
                else:
                    raw.ping(reconnect=True, attempts=2, delay=1)
                return raw
            except Exception:
                try:
                    raw.close()
                except Exception:
                    pass
        return self._open_raw_conn()

    @contextlib.contextmanager
    def _borrow_conn(self) -> Iterator[Any]:
        raw = self._acquire_raw_conn()
        try:
            yield raw
        except Exception:
            try:
                raw.close()
            except Exception:
                pass
            raise
        else:
            try:
                # Xóa snapshot/giao dịch dở để kết nối trong pool luôn thấy dữ liệu mới nhất
                raw.rollback()
                self._pool.put_nowait(raw)
            except Exception:
                try:
                    raw.close()
                except Exception:
                    pass

    def _make_cursor(self, conn: Any, dict_rows: bool = True) -> Any:
        if self._driver_name == "mysql.connector":
            return conn.cursor(dictionary=dict_rows)
        return conn.cursor()

    def init_schema(self) -> None:
        schema_path = self.schema_dir / "schema.mysql.sql"
        stmts = _split_sql_statements(schema_path.read_text(encoding="utf-8"))
        max_attempts = 4
        with self._init_schema_lock:
            for attempt in range(1, max_attempts + 1):
                try:
                    with self._borrow_conn() as conn:
                        cur = self._make_cursor(conn, dict_rows=True)
                        try:
                            try:
                                cur.execute("SET SESSION lock_wait_timeout = 12")
                            except Exception:
                                pass

                            cur.execute("SHOW TABLES")
                            raw_tables = cur.fetchall() or []
                            existing_tables = set()
                            for row in raw_tables:
                                if isinstance(row, dict) and row:
                                    existing_tables.add(str(next(iter(row.values()))).lower())
                                elif row:
                                    existing_tables.add(str(row[0]).lower())

                            created_any = False
                            for stmt in stmts:
                                tbl = _extract_create_table_name(stmt)
                                if tbl and tbl in existing_tables:
                                    continue
                                cur.execute(stmt)
                                created_any = True
                            if created_any:
                                conn.commit()

                            try:
                                cur.execute("SHOW COLUMNS FROM exams")
                                existing_cols = {
                                    row.get("Field") if isinstance(row, dict) else row[0]
                                    for row in (cur.fetchall() or [])
                                }
                                altered = False
                                if "leave_data_json" not in existing_cols:
                                    cur.execute(
                                        "ALTER TABLE exams ADD COLUMN leave_data_json LONGTEXT NULL AFTER manual_match_overrides_json"
                                    )
                                    altered = True
                                if "leave_match_overrides_json" not in existing_cols:
                                    cur.execute(
                                        "ALTER TABLE exams ADD COLUMN leave_match_overrides_json LONGTEXT NULL AFTER leave_data_json"
                                    )
                                    altered = True
                                if altered:
                                    conn.commit()
                            except Exception:
                                pass

                            try:
                                cur.execute("SET SESSION lock_wait_timeout = DEFAULT")
                            except Exception:
                                pass
                        finally:
                            try:
                                cur.close()
                            except Exception:
                                pass
                    return
                except Exception as exc:
                    if _is_transient_mysql_error(exc) and attempt < max_attempts:
                        delay = 2 * attempt
                        sys.stderr.write(
                            f"[init_schema] MySQL/TiDB tạm thời gián đoạn (lần {attempt}/{max_attempts}): {exc}. Thử lại sau {delay}s...\n"
                        )
                        sys.stderr.flush()
                        time.sleep(delay)
                        continue
                    raise

    def query_all(self, sql: str, params: Sequence[Any] = ()) -> List[Dict[str, Any]]:
        has_params = bool(params)
        q = _translate_qmarks_to_mysql(sql, has_params)
        with self._borrow_conn() as conn:
            cur = self._make_cursor(conn, dict_rows=True)
            try:
                if has_params:
                    cur.execute(q, tuple(params))
                else:
                    cur.execute(q)
                return list(cur.fetchall() or [])
            finally:
                try:
                    cur.close()
                except Exception:
                    pass

    def execute(self, sql: str, params: Sequence[Any] = ()) -> int:
        has_params = bool(params)
        q = _translate_qmarks_to_mysql(sql, has_params)
        with self._borrow_conn() as conn:
            cur = self._make_cursor(conn, dict_rows=False)
            try:
                if has_params:
                    cur.execute(q, tuple(params))
                else:
                    cur.execute(q)
                rc = cur.rowcount
                conn.commit()
                return rc
            finally:
                try:
                    cur.close()
                except Exception:
                    pass

    def upsert_rows(self, table: str, columns: Sequence[str], pk_col: str, rows: Sequence[Sequence[Any]]) -> int:
        if not rows:
            return 0
        cols_str = ", ".join(columns)
        placeholders = ", ".join(["%s"] * len(columns))
        updates = ", ".join(f"{c}=VALUES({c})" for c in columns if c != pk_col)
        if updates:
            sql = f"INSERT INTO {table} ({cols_str}) VALUES ({placeholders}) ON DUPLICATE KEY UPDATE {updates}"
        else:
            sql = f"INSERT IGNORE INTO {table} ({cols_str}) VALUES ({placeholders})"
        with self._borrow_conn() as conn:
            cur = self._make_cursor(conn, dict_rows=False)
            try:
                cur.executemany(sql, [tuple(r) for r in rows])
                rc = cur.rowcount
                conn.commit()
                return rc
            finally:
                try:
                    cur.close()
                except Exception:
                    pass

    def close(self) -> None:
        while True:
            try:
                raw = self._pool.get_nowait()
            except queue.Empty:
                break
            try:
                raw.close()
            except Exception:
                pass


def create_adapters(config: Dict[str, Any]) -> Tuple[DatabaseAdapter, Optional[DatabaseAdapter], Optional[str]]:
    """
    Returns (primary_adapter, secondary_adapter, warning_msg).
    - In 'sqlite': primary = SQLiteAdapter, secondary = None.
    - In 'mysql': primary = MySQLAdapter, secondary = None (falls back to SQLite if MySQL/TiDB unreachable).
    - In 'dual': primary = MySQLAdapter if reachable else SQLiteAdapter, secondary = SQLiteAdapter (both stay synced!).
    """
    schema_dir: Path = config["schema_dir"]  # type: ignore[assignment]
    sqlite_path: Path = config["sqlite_path"]  # type: ignore[assignment]
    journal_mode = str(config.get("sqlite_journal_mode") or "")
    mode = str(config.get("mode", "sqlite"))

    sqlite_adapter: Optional[SQLiteAdapter] = None
    mysql_adapter: Optional[MySQLAdapter] = None
    warning: Optional[str] = None

    if mode in ("sqlite", "dual") or not config.get("has_mysql_env"):
        sqlite_adapter = SQLiteAdapter(sqlite_path, schema_dir, journal_mode=journal_mode)

    if mode in ("mysql", "dual") and config.get("has_mysql_env"):
        try:
            mysql_adapter = MySQLAdapter(config["mysql"], schema_dir)  # type: ignore[arg-type]
        except Exception as exc:
            warning = f"Không thể kết nối MySQL/TiDB ({exc}); đang chạy dự phòng trên SQLite."
            if sqlite_adapter is None:
                sqlite_adapter = SQLiteAdapter(sqlite_path, schema_dir, journal_mode=journal_mode)

    if mode == "dual":
        if mysql_adapter is not None and sqlite_adapter is not None:
            return mysql_adapter, sqlite_adapter, warning
        assert sqlite_adapter is not None
        return sqlite_adapter, None, warning

    if mode == "mysql" and mysql_adapter is not None:
        return mysql_adapter, None, warning

    assert sqlite_adapter is not None
    return sqlite_adapter, None, warning
