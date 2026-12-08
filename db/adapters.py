# db/adapters.py
"""Database adapters providing a unified API over SQLite (local) and MySQL (Wasmer Edge)."""

from __future__ import annotations

import sqlite3
import threading
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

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
)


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


class DatabaseAdapter:
    dialect: str = "base"

    def __init__(self, schema_dir: Path):
        self.schema_dir = Path(schema_dir)
        self.lock = threading.RLock()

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


class SQLiteAdapter(DatabaseAdapter):
    dialect = "sqlite"

    def __init__(self, db_path: Path, schema_dir: Path):
        super().__init__(schema_dir)
        self.db_path = Path(db_path)
        self._conn: Optional[sqlite3.Connection] = None
        self._connect()
        self.init_schema()

    def _connect(self) -> None:
        try:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.db_path), check_same_thread=False, timeout=15.0)
        except OSError:
            # Read-only container fallback (e.g., Wasmer WASI sandbox if data/ isn't writable)
            fallback = Path("/tmp") / self.db_path.name
            conn = sqlite3.connect(str(fallback), check_same_thread=False, timeout=15.0)
            self.db_path = fallback
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        try:
            conn.execute("PRAGMA journal_mode = DELETE;")
        except sqlite3.OperationalError:
            pass
        conn.execute("PRAGMA busy_timeout = 5000;")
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
        self.cfg = dict(mysql_cfg)
        self._driver_name = ""
        self._conn: Any = None
        self._connect()
        self.init_schema()

    def _connect(self) -> None:
        ssl_cfg = {"ssl": {}} if self.cfg.get("ssl") else {}
        try:
            import pymysql  # type: ignore
            import pymysql.cursors  # type: ignore

            self._driver_name = "pymysql"
            kwargs: Dict[str, Any] = {
                "host": self.cfg["host"],
                "port": int(self.cfg.get("port", 3306)),
                "user": self.cfg["user"],
                "password": self.cfg["password"],
                "database": self.cfg["database"],
                "charset": "utf8mb4",
                "cursorclass": pymysql.cursors.DictCursor,
                "autocommit": False,
                "connect_timeout": 10,
            }
            if ssl_cfg:
                kwargs["ssl"] = {}
            self._conn = pymysql.connect(**kwargs)
            return
        except ImportError:
            pass

        try:
            import mysql.connector  # type: ignore

            self._driver_name = "mysql.connector"
            self._conn = mysql.connector.connect(
                host=self.cfg["host"],
                port=int(self.cfg.get("port", 3306)),
                user=self.cfg["user"],
                password=self.cfg["password"],
                database=self.cfg["database"],
                charset="utf8mb4",
                autocommit=False,
                connection_timeout=10,
            )
            return
        except ImportError as exc:
            raise RuntimeError(
                "Chưa cài driver MySQL cho Python (cần pymysql trong requirements.txt hoặc pip install PyMySQL)."
            ) from exc

    def _ensure_conn(self) -> None:
        if self._conn is None:
            self._connect()
            return
        try:
            if self._driver_name == "pymysql":
                self._conn.ping(reconnect=True)
            else:
                self._conn.ping(reconnect=True, attempts=2, delay=1)
        except Exception:
            self._connect()

    @staticmethod
    def _adapt_sql(sql: str) -> str:
        return sql.replace("?", "%s")

    def init_schema(self) -> None:
        schema_path = self.schema_dir / "schema.mysql.sql"
        stmts = _split_sql_statements(schema_path.read_text(encoding="utf-8"))
        with self.lock:
            self._ensure_conn()
            cur = self._conn.cursor()
            for stmt in stmts:
                cur.execute(stmt)
            try:
                cur.execute("SHOW COLUMNS FROM exams")
                existing_cols = {row.get("Field") if isinstance(row, dict) else row[0] for row in cur.fetchall()}
                if "leave_data_json" not in existing_cols:
                    cur.execute("ALTER TABLE exams ADD COLUMN leave_data_json LONGTEXT NULL AFTER manual_match_overrides_json")
                if "leave_match_overrides_json" not in existing_cols:
                    cur.execute("ALTER TABLE exams ADD COLUMN leave_match_overrides_json LONGTEXT NULL AFTER leave_data_json")
            except Exception:
                pass
            self._conn.commit()
            cur.close()

    def query_all(self, sql: str, params: Sequence[Any] = ()) -> List[Dict[str, Any]]:
        q = self._adapt_sql(sql)
        with self.lock:
            self._ensure_conn()
            if self._driver_name == "mysql.connector":
                cur = self._conn.cursor(dictionary=True)
            else:
                cur = self._conn.cursor()
            cur.execute(q, tuple(params))
            rows = list(cur.fetchall())
            cur.close()
            return rows

    def execute(self, sql: str, params: Sequence[Any] = ()) -> int:
        q = self._adapt_sql(sql)
        with self.lock:
            self._ensure_conn()
            cur = self._conn.cursor()
            cur.execute(q, tuple(params))
            rc = cur.rowcount
            self._conn.commit()
            cur.close()
            return rc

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
        with self.lock:
            self._ensure_conn()
            cur = self._conn.cursor()
            cur.executemany(sql, [tuple(r) for r in rows])
            rc = cur.rowcount
            self._conn.commit()
            cur.close()
            return rc


def create_adapters(config: Dict[str, Any]) -> Tuple[DatabaseAdapter, Optional[DatabaseAdapter], Optional[str]]:
    """
    Returns (primary_adapter, secondary_adapter, warning_msg).
    - In 'sqlite': primary = SQLiteAdapter, secondary = None.
    - In 'mysql': primary = MySQLAdapter, secondary = None (falls back to SQLite if MySQL unreachable).
    - In 'dual': primary = MySQLAdapter if reachable else SQLiteAdapter, secondary = SQLiteAdapter (both stay synced!).
    """
    schema_dir: Path = config["schema_dir"]  # type: ignore[assignment]
    sqlite_path: Path = config["sqlite_path"]  # type: ignore[assignment]
    mode = str(config.get("mode", "sqlite"))

    sqlite_adapter: Optional[SQLiteAdapter] = None
    mysql_adapter: Optional[MySQLAdapter] = None
    warning: Optional[str] = None

    if mode in ("sqlite", "dual") or not config.get("has_mysql_env"):
        sqlite_adapter = SQLiteAdapter(sqlite_path, schema_dir)

    if mode in ("mysql", "dual") and config.get("has_mysql_env"):
        try:
            mysql_adapter = MySQLAdapter(config["mysql"], schema_dir)  # type: ignore[arg-type]
        except Exception as exc:
            warning = f"Không thể kết nối MySQL ({exc}); đang chạy dự phòng trên SQLite."
            if sqlite_adapter is None:
                sqlite_adapter = SQLiteAdapter(sqlite_path, schema_dir)

    if mode == "dual":
        if mysql_adapter is not None and sqlite_adapter is not None:
            return mysql_adapter, sqlite_adapter, warning
        assert sqlite_adapter is not None
        return sqlite_adapter, None, warning

    if mode == "mysql" and mysql_adapter is not None:
        return mysql_adapter, None, warning

    assert sqlite_adapter is not None
    return sqlite_adapter, None, warning
