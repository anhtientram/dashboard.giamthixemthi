#!/bin/zsh
cd "$(dirname "$0")"
PORT=8765
echo "Đang khởi động ứng dụng Xếp Giám Thị Coi Thi (SQLite Database) tại http://127.0.0.1:${PORT} ..."
(sleep 1 && open "http://127.0.0.1:${PORT}") &
/usr/bin/python3 server.py
