# db/config.py
"""Zero-dependency environment and .env configuration loader for SQLite, MySQL & TiDB Cloud (local / Wasmer Edge)."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Dict


def parse_dotenv(env_path: Path) -> Dict[str, str]:
    values: Dict[str, str] = {}
    if not env_path.is_file():
        return values
    try:
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key:
                values[key] = val
    except OSError:
        pass
    return values


def _parse_int(raw: str, default: int) -> int:
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


def load_db_config(base_dir: Path | None = None) -> Dict[str, object]:
    root = Path(base_dir) if base_dir else Path(__file__).resolve().parent.parent
    dotenv = parse_dotenv(root / ".env")

    def get_env(name: str, default: str = "") -> str:
        val = os.environ.get(name)
        if val is not None and val != "":
            return val
        dot_val = dotenv.get(name)
        if dot_val is not None and dot_val != "":
            return dot_val
        return default

    raw_host = get_env("DB_HOST", "").strip()
    db_host = "" if raw_host.startswith("${") else raw_host
    db_port = _parse_int(get_env("DB_PORT", "3306").strip(), 3306)
    db_name = (get_env("DB_NAME", "") or get_env("DB_DATABASE", "")).strip()
    db_user = (get_env("DB_USERNAME", "") or get_env("DB_USER", "")).strip()
    db_password = get_env("DB_PASSWORD", "")
    db_ssl = get_env("DB_SSL", "auto").strip().lower() or "auto"
    db_ssl_ca = get_env("DB_SSL_CA", "").strip()

    connect_timeout = _parse_int(get_env("DB_CONNECT_TIMEOUT", "15").strip(), 15)
    read_timeout = _parse_int(get_env("DB_READ_TIMEOUT", "30").strip(), 30)
    write_timeout = _parse_int(get_env("DB_WRITE_TIMEOUT", "30").strip(), 30)

    data_dir_raw = get_env("DATA_DIR", "").strip()
    raw_sqlite = (get_env("DB_PATH", "") or get_env("SQLITE_PATH", "")).strip()
    if raw_sqlite:
        sqlite_path = Path(raw_sqlite)
        if not sqlite_path.is_absolute():
            sqlite_path = root / sqlite_path
    elif data_dir_raw:
        data_dir = Path(data_dir_raw)
        if not data_dir.is_absolute():
            data_dir = root / data_dir
        sqlite_path = data_dir / "giam_thi.db"
    else:
        sqlite_path = root / "data" / "giam_thi.db"

    sqlite_journal_mode = get_env("SQLITE_JOURNAL_MODE", "").strip().upper()

    db_engine = get_env("DB_ENGINE", "").strip().lower()
    raw_mode = get_env("DB_MODE", "auto").strip().lower()
    has_mysql_env = bool(db_host and db_name and db_user)

    if db_engine == "sqlite" or raw_mode == "sqlite":
        mode = "sqlite"
    elif raw_mode == "dual":
        mode = "dual"
    elif db_engine == "mysql" or raw_mode == "mysql":
        mode = "mysql"
    else:
        mode = "mysql" if has_mysql_env else "sqlite"

    server_port = _parse_int(get_env("PORT", "8765").strip(), 8765)

    return {
        "root_dir": root,
        "schema_dir": root / "database",
        "mode": mode,
        "sqlite_path": sqlite_path,
        "sqlite_journal_mode": sqlite_journal_mode,
        "has_mysql_env": has_mysql_env,
        "mysql": {
            "host": db_host,
            "port": db_port,
            "database": db_name,
            "user": db_user,
            "password": db_password,
            "ssl": db_ssl,
            "ssl_ca": db_ssl_ca,
            "connect_timeout": connect_timeout,
            "read_timeout": read_timeout,
            "write_timeout": write_timeout,
        },
        "sync_token": get_env("SYNC_TOKEN", ""),
        "port": server_port,
        "host": get_env("HOST", "0.0.0.0").strip() or "0.0.0.0",
    }
