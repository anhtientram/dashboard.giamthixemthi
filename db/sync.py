# db/sync.py
"""Synchronization engine between SQLite <-> MySQL (direct dual-DB or HTTPS remote Wasmer Edge)."""

from __future__ import annotations

import argparse
import json
import urllib.error
import urllib.request
from typing import Any, Dict

from .adapters import DatabaseAdapter, MySQLAdapter, SQLiteAdapter, create_adapters
from .config import load_db_config
from .repository import ExamRepository


def sync_direct(
    sqlite_adapter: DatabaseAdapter,
    mysql_adapter: DatabaseAdapter,
    direction: str = "bidirectional",
) -> Dict[str, Any]:
    """
    Synchronizes all 11 business tables between SQLite and MySQL directly:
    - 'push_to_mysql': SQLite -> MySQL
    - 'pull_to_sqlite': MySQL -> SQLite
    - 'bidirectional': timestamp-based ('updated_at') merge in both directions
    """
    sqlite_repo = ExamRepository(sqlite_adapter)
    mysql_repo = ExamRepository(mysql_adapter)

    sqlite_tables = sqlite_repo.export_raw_tables()
    mysql_tables = mysql_repo.export_raw_tables()

    pushed: Dict[str, Any] = {"counts": {}}
    pulled: Dict[str, Any] = {"counts": {}}

    if direction in ("push_to_mysql", "push", "bidirectional"):
        pushed = mysql_repo.merge_raw_tables(sqlite_tables, overwrite=(direction in ("push_to_mysql", "push")))
    if direction in ("pull_to_sqlite", "pull", "bidirectional"):
        pulled = sqlite_repo.merge_raw_tables(mysql_tables, overwrite=(direction in ("pull_to_sqlite", "pull")))

    summary = {
        "mode": "direct",
        "direction": direction,
        "pushedToMysql": pushed.get("counts", {}),
        "pulledToSqlite": pulled.get("counts", {}),
        "sqliteTotalRows": sum(sqlite_adapter.get_table_counts().values()),
        "mysqlTotalRows": sum(mysql_adapter.get_table_counts().values()),
    }
    mysql_repo.record_sync_metadata("direct_sqlite_mysql", direction, "ok", summary)
    sqlite_repo.record_sync_metadata("direct_sqlite_mysql", direction, "ok", summary)
    return summary


def _http_json(url: str, method: str = "GET", payload: Dict[str, Any] | None = None, token: str = "") -> Dict[str, Any]:
    headers = {"Accept": "application/json"}
    if token:
        headers["X-Sync-Token"] = token
    body_bytes = None
    if payload is not None:
        body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=body_bytes, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="ignore")
        raise RuntimeError(f"Wasmer HTTP {err.code}: {detail or err.reason}") from err
    except urllib.error.URLError as err:
        raise RuntimeError(f"Không kết nối được tới server Wasmer ({err.reason}).") from err


def sync_with_remote_wasmer(
    local_repo: ExamRepository,
    remote_url: str,
    sync_token: str = "",
    direction: str = "bidirectional",
) -> Dict[str, Any]:
    """
    Synchronizes local SQLite DB with a deployed Wasmer Edge (MySQL) instance over HTTPS JSON.
    """
    base = remote_url.strip().rstrip("/")
    if not (base.startswith("http://") or base.startswith("https://")):
        raise ValueError("URL Wasmer Edge phải bắt đầu bằng https:// hoặc http://")

    endpoint = f"{base}/api/db/sync-bundle"
    local_tables = local_repo.export_raw_tables()
    remote_res: Dict[str, Any] = {}
    pulled: Dict[str, Any] = {"counts": {}}

    if direction == "pull":
        remote_data = _http_json(endpoint, "GET", None, sync_token)
        pulled = local_repo.merge_raw_tables(remote_data.get("tables") or {}, overwrite=False)
    elif direction == "push":
        remote_res = _http_json(endpoint, "POST", {"tables": local_tables, "overwrite": True}, sync_token)
    else:
        # Bidirectional: fetch remote -> merge into local -> push merged local back
        remote_data = _http_json(endpoint, "GET", None, sync_token)
        pulled = local_repo.merge_raw_tables(remote_data.get("tables") or {}, overwrite=False)
        merged_local = local_repo.export_raw_tables()
        remote_res = _http_json(endpoint, "POST", {"tables": merged_local, "overwrite": False}, sync_token)

    summary = {
        "mode": "remote_https",
        "remoteUrl": base,
        "direction": direction,
        "pulledToLocal": pulled.get("counts", {}),
        "pushedToRemote": (remote_res.get("merged") or {}).get("counts", {}),
        "remoteCounts": remote_res.get("counts", {}),
    }
    local_repo.record_sync_metadata(f"remote:{base}", direction, "ok", summary)
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Đồng bộ SQLite <-> MySQL / Wasmer Edge")
    parser.add_argument("--direction", default="bidirectional", choices=["bidirectional", "push", "pull"])
    parser.add_argument("--remote", default="", help="URL ứng dụng Wasmer Edge (tùy chọn)")
    parser.add_argument("--token", default="", help="SYNC_TOKEN khớp với biến môi trường trên Wasmer")
    args = parser.parse_args()

    cfg = load_db_config()
    primary, secondary, warn = create_adapters(cfg)
    if warn:
        print("Cảnh báo:", warn)
    repo = ExamRepository(primary, secondary)

    if args.remote:
        res = sync_with_remote_wasmer(repo, args.remote, args.token or str(cfg.get("sync_token") or ""), args.direction)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        sqlite_ad = SQLiteAdapter(cfg["sqlite_path"], cfg["schema_dir"])  # type: ignore[arg-type]
        if not cfg.get("has_mysql_env"):
            raise SystemExit("Chưa có biến môi trường MySQL (DB_HOST, DB_NAME, DB_USERNAME) và chưa truyền --remote.")
        mysql_ad = MySQLAdapter(cfg["mysql"], cfg["schema_dir"])  # type: ignore[arg-type]
        res = sync_direct(sqlite_ad, mysql_ad, args.direction)
        print(json.dumps(res, ensure_ascii=False, indent=2))
