#!/bin/zsh
cd "$(dirname "$0")"
PORT=8765
echo "Đang khởi động ứng dụng Xếp Giám Thị Coi Thi tại http://localhost:${PORT} ..."
(sleep 1 && open "http://localhost:${PORT}") &
/usr/bin/python3 -m http.server ${PORT}
