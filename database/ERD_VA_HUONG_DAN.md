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

## 3. Triển khai lên Wasmer Edge kèm MySQL
`app.yaml` đã cấu hình sẵn:
```yaml
capabilities:
  database:
    engine: mysql
```
Khi chạy `wasmer deploy`, Wasmer tự cấp phát MySQL và bơm `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USERNAME`, `DB_PASSWORD` vào `server.py`. Nếu đặt thêm `SYNC_TOKEN=<mật_khẩu_mạnh>` trên Wasmer Dashboard, endpoint đồng bộ sẽ được bảo vệ bằng header `X-Sync-Token`.

## 4. Đồng bộ 2 chiều SQLite ↔ MySQL
1. **Đồng bộ trực tiếp (`dual` mode)**: Khi biến môi trường có `DB_HOST` (hoặc đặt `DB_MODE=dual`), ứng dụng ghi đồng thời sang MySQL + SQLite và có thể đồng bộ 2 chiều trực tiếp qua nút bấm trong Bước 7 hoặc CLI `python3 db/sync.py --direction bidirectional`.
2. **Đồng bộ từ máy trường (SQLite) tới Wasmer Edge (MySQL)**: Vào **Bước 7 → Quản trị Cơ sở dữ liệu**, dán URL Wasmer (ví dụ `https://your-app.wasmer.app`) và `SYNC_TOKEN`, sau đó chọn **Đẩy lên Wasmer**, **Kéo về máy**, hoặc **Đồng bộ 2 chiều** (so khớp từng dòng theo `updated_at`, bản mới hơn thắng).
