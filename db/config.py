# db/config.py
"""Zero-dependency environment and .env configuration loader for SQLite & MySQL (local / Wasmer Edge)."""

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


def load_db_config(base_dir: Path | None = None) -> Dict[str, object]:
    root = Path(base_dir) if base_dir else Path(__file__).resolve().parent.parent
    dotenv = parse_dotenv(root / ".env")

    def get_env(name: str, default: str = "") -> str:
        return os.environ.get(name) or dotenv.get(name) or default

    db_host = get_env("DB_HOST", "")
    db_port_raw = get_env("DB_PORT", "3306")
    try:
        db_port = int(db_port_raw)
    except ValueError:
        db_port = 3306

    db_name = get_env("DB_NAME", "")
    db_user = get_env("DB_USERNAME", "") or get_env("DB_USER", "")
    db_password = get_env("DB_PASSWORD", "")
    db_ssl = get_env("DB_SSL", "false").lower() in ("1", "true", "yes", "on")

    raw_sqlite = get_env("SQLITE_PATH", "data/giam_thi.db")
    sqlite_path = Path(raw_sqlite)
    if not sqlite_path.is_absolute():
        sqlite_path = root / sqlite_path

    raw_mode = get_env("DB_MODE", "auto").lower().strip()
    has_mysql_env = bool(db_host and db_name and db_user)
    if raw_mode in ("sqlite", "mysql", "dual"):
        mode = raw_mode
    else:
        mode = "dual" if has_mysql_env else "sqlite"

    port_raw = get_env("PORT", "8765")
    try:
        server_port = int(port_raw)
    except ValueError:
        server_port = 8765

    return {
        "root_dir": root,
        "schema_dir": root / "database",
        "mode": mode,
        "sqlite_path": sqlite_path,
        "has_mysql_env": has_mysql_env,
        "mysql": {
            "host": db_host,
            "port": db_port,
            "database": db_name,
            "user": db_user,
            "password": db_password,
            "ssl": db_ssl,
        },
        "sync_token": get_env("SYNC_TOKEN", ""),
        "port": server_port,
        "host": get_env("HOST", "0.0.0.0"),
    }
