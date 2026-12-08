-- database/schema.sqlite.sql
-- Normalized 12-table relational schema for SQLite 3 (local workstation / standalone deployment)

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS app_settings (
  key_name TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS teachers (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE,
  ho TEXT NOT NULL DEFAULT '',
  ten TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT 'Khác',
  role TEXT NOT NULL DEFAULT 'GT',
  category TEXT NOT NULL DEFAULT 'Biên chế',
  health_limited INTEGER NOT NULL DEFAULT 0,
  allowed_room_names_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS council_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  exam_info_json TEXT NOT NULL DEFAULT '{}',
  form_config_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS matrix_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  filename TEXT NOT NULL DEFAULT '',
  columns_json TEXT NOT NULL DEFAULT '[]',
  rows_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS exams (
  id TEXT PRIMARY KEY,
  exam_name TEXT NOT NULL DEFAULT '',
  council_name TEXT NOT NULL DEFAULT '',
  school_year TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL DEFAULT '',
  end_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  shifts_confirmed INTEGER NOT NULL DEFAULT 0,
  confirmed_at TEXT,
  locked INTEGER NOT NULL DEFAULT 0,
  locked_at TEXT,
  locked_by TEXT,
  history_id TEXT,
  exam_info_json TEXT NOT NULL DEFAULT '{}',
  form_config_json TEXT NOT NULL DEFAULT '{}',
  schedule_import_json TEXT NOT NULL DEFAULT '{}',
  filter_config_json TEXT NOT NULL DEFAULT '{}',
  matrix_data_json TEXT,
  manual_match_overrides_json TEXT NOT NULL DEFAULT '{}',
  leave_data_json TEXT,
  leave_match_overrides_json TEXT NOT NULL DEFAULT '{}',
  filter_result_json TEXT,
  assignment_seed INTEGER,
  assignment_generated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS exam_shifts (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  exam_date TEXT NOT NULL DEFAULT '',
  weekday TEXT NOT NULL DEFAULT '',
  period_of_day TEXT NOT NULL DEFAULT 'Sáng',
  subject TEXT NOT NULL DEFAULT '',
  grade TEXT NOT NULL DEFAULT '',
  start_time TEXT NOT NULL DEFAULT '',
  end_time TEXT NOT NULL DEFAULT '',
  room_count INTEGER NOT NULL DEFAULT 1,
  room_list_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  confirmed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS shift_assignments (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL DEFAULT '',
  assignment_type TEXT NOT NULL DEFAULT 'room',
  room_name TEXT NOT NULL DEFAULT '',
  slot_index INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
  FOREIGN KEY (shift_id) REFERENCES exam_shifts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS assignment_plans (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  saved_by TEXT NOT NULL DEFAULT '',
  assignment_json TEXT NOT NULL DEFAULT '{}',
  summary_json TEXT NOT NULL DEFAULT '{}',
  saved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS assignment_adjustments (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL,
  shift_id TEXT NOT NULL DEFAULT '',
  user_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS exam_history (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL DEFAULT '',
  exam_name TEXT NOT NULL DEFAULT '',
  council_name TEXT NOT NULL DEFAULT '',
  school_year TEXT NOT NULL DEFAULT '',
  saved_by TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  locked INTEGER NOT NULL DEFAULT 0,
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  saved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id TEXT PRIMARY KEY,
  user_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_metadata (
  sync_key TEXT PRIMARY KEY,
  last_sync_at TEXT,
  direction TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  summary_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_states (
  device_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  teacher_count INTEGER NOT NULL DEFAULT 0,
  bundle_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_teachers_name ON teachers(ten, ho);
CREATE INDEX IF NOT EXISTS idx_teachers_cat ON teachers(category, role);
CREATE INDEX IF NOT EXISTS idx_shifts_exam ON exam_shifts(exam_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_assign_exam_shift ON shift_assignments(exam_id, shift_id);
CREATE INDEX IF NOT EXISTS idx_assign_teacher ON shift_assignments(teacher_id);
CREATE INDEX IF NOT EXISTS idx_history_saved ON exam_history(saved_at);
CREATE INDEX IF NOT EXISTS idx_logs_created ON activity_logs(created_at);
