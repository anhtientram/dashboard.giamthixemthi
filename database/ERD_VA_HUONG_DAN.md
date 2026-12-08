# Kiến trúc Database 12 Bảng & Hướng dẫn Bảo trì / Triển khai Wasmer Edge

## 1. Sơ đồ quan hệ dữ liệu (ERD)

```mermaid
erDiagram
  exams ||--o{ exam_shifts : "1 kỳ thi có nhiều ca"
  exams ||--o{ assignment_plans : "1 kỳ thi có nhiều phương án"
  exams ||--o{ assignment_adjustments : "nhật ký điều chỉnh"
  exam_shifts ||--o{ shift_assignments : "phân công GT theo phòng/dự phòng/VP/GS"
  teachers ||--o{ shift_assignments : "giáo viên gốc"

  app_settings {
    string key_name PK
    text value_json
    string updated_at
  }
  teachers {
    string id PK
    string code UK
    string ho
    string ten
    string subject
    string role
    string category
    int health_limited
    text allowed_room_names_json
    string note
    string created_at
    string updated_at
  }
  council_templates {
    string id PK
    string name
    text exam_info_json
    text form_config_json
    string updated_at
  }
  matrix_templates {
    string id PK
    string name
    string filename
    text columns_json
    text rows_json
    string updated_at
  }
  exams {
    string id PK
    string exam_name
    string council_name
    string school_year
    int shifts_confirmed
    int locked
    string updated_at
  }
  exam_shifts {
    string id PK
    string exam_id FK
    int sort_order
    string exam_date
    string weekday
    string period_of_day
    string subject
    int room_count
    text room_list_json
    int confirmed
  }
  shift_assignments {
    string id PK
    string exam_id FK
    string shift_id FK
    string teacher_id
    string assignment_type
    string room_name
    int slot_index
    string note
  }
  assignment_plans {
    string id PK
    string exam_id FK
    string name
    text assignment_json
    text summary_json
    string saved_at
  }
  assignment_adjustments {
    string id PK
    string exam_id FK
    string shift_id
    string user_name
    string detail
    string created_at
  }
  exam_history {
    string id PK
    string exam_id
    string exam_name
    int locked
    text snapshot_json
    string saved_at
  }
  activity_logs {
    string id PK
    string user_name
    string action
    string detail
    string created_at
  }
  sync_metadata {
    string sync_key PK
    string last_sync_at
    string direction
    string status
    text summary_json
  }
```

## 2. Chạy cục bộ bằng SQLite (Không cần cài thêm gói)
```bash
python3 server.py
```
- Mở `http://127.0.0.1:8765`.
- Dữ liệu lưu tại `data/giam_thi.db` (tự động tạo schema 12 bảng và tự di chuyển dữ liệu cũ từ `localStorage` sang nếu DB còn trống).

## 3. Triển khai lên Wasmer Edge (Anybuild) kèm SQLite / MySQL / TiDB Cloud
Dự án được cấu hình theo chuẩn Wasmer Edge Anybuild giống `APP-SINH HỌC 12`:
- Entrypoint: `main.py` (gọi `server.main()`).
- Thư viện: `requirements.txt` (`PyMySQL>=1.1.0`).
- `app.yaml` bật volume bền vững `/data` và đặt `enableDatabase: false` để chủ động kết nối **TiDB Cloud** hoặc **MySQL** ngoài (nếu không khai báo `DB_HOST`, ứng dụng tự dùng SQLite tại `/data/giam_thi.db`).

Để kết nối **TiDB Cloud** (hoặc MySQL) trên Wasmer Edge, thêm các biến môi trường sau trong Wasmer Dashboard (Environment Variables / Secrets):
- `DB_HOST`: ví dụ `gateway01.ap-southeast-1.prod.aws.tidbcloud.com`
- `DB_PORT`: `4000` (với TiDB Cloud) hoặc `3306` (với MySQL thường)
- `DB_NAME`: tên database (ví dụ `test` hoặc `xep_giam_thi`)
- `DB_USERNAME`: tài khoản DB (hỗ trợ cả `DB_USER`)
- `DB_PASSWORD`: mật khẩu DB
- `DB_SSL`: `auto` (mặc định — tự động bật TLS khi kết nối host từ xa như TiDB Cloud, tự tắt với `localhost`/`127.0.0.1`)
- `SYNC_TOKEN` (tùy chọn): mã bảo vệ endpoint đồng bộ qua header `X-Sync-Token`

## 4. Đồng bộ 2 chiều SQLite ↔ MySQL / TiDB Cloud
1. **Chế độ tự động (`auto`)**: Có `DB_HOST` + `DB_NAME` + `DB_USERNAME` thì dùng MySQL/TiDB Cloud với connection pool `PyMySQL` và tự tạo 12 bảng (bỏ qua các bảng đã tồn tại để tránh nghẽn MDL khi cold-start); ngược lại dùng SQLite cục bộ.
2. **Đồng bộ trực tiếp (`dual` mode)**: Đặt `DB_MODE=dual` cùng các biến `DB_*` để ghi đồng thời sang MySQL/TiDB + SQLite và đồng bộ 2 chiều qua Bước 7 hoặc CLI `python3 db/sync.py --direction bidirectional`.
3. **Đồng bộ từ máy trường (SQLite) tới Wasmer Edge (MySQL/TiDB)**: Vào **Bước 7 → Quản trị Cơ sở dữ liệu**, dán URL Wasmer (ví dụ `https://your-app.wasmer.app`) và `SYNC_TOKEN`, sau đó chọn **Đẩy lên Wasmer**, **Kéo về máy**, hoặc **Đồng bộ 2 chiều** (so khớp từng dòng theo `updated_at`, bản mới hơn thắng).
