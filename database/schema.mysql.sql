-- database/schema.mysql.sql
-- Normalized 12-table relational schema for MySQL 8+ / MariaDB (Wasmer Edge / Cloud)

CREATE TABLE IF NOT EXISTS app_settings (
  key_name VARCHAR(128) NOT NULL,
  value_json LONGTEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (key_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS teachers (
  id VARCHAR(96) NOT NULL,
  code VARCHAR(32) NULL,
  ho VARCHAR(191) NOT NULL DEFAULT '',
  ten VARCHAR(128) NOT NULL DEFAULT '',
  subject VARCHAR(128) NOT NULL DEFAULT 'Khác',
  role VARCHAR(32) NOT NULL DEFAULT 'GT',
  category VARCHAR(64) NOT NULL DEFAULT 'Biên chế',
  health_limited TINYINT(1) NOT NULL DEFAULT 0,
  allowed_room_names_json LONGTEXT NOT NULL,
  note TEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_teachers_code (code),
  INDEX idx_teachers_name (ten, ho),
  INDEX idx_teachers_cat (category, role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS council_templates (
  id VARCHAR(96) NOT NULL,
  name VARCHAR(255) NOT NULL,
  exam_info_json LONGTEXT NOT NULL,
  form_config_json LONGTEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS matrix_templates (
  id VARCHAR(96) NOT NULL,
  name VARCHAR(255) NOT NULL,
  filename VARCHAR(255) NOT NULL DEFAULT '',
  columns_json LONGTEXT NOT NULL,
  rows_json LONGTEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS exams (
  id VARCHAR(96) NOT NULL,
  exam_name VARCHAR(255) NOT NULL DEFAULT '',
  council_name VARCHAR(255) NOT NULL DEFAULT '',
  school_year VARCHAR(64) NOT NULL DEFAULT '',
  start_date VARCHAR(32) NOT NULL DEFAULT '',
  end_date VARCHAR(32) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  shifts_confirmed TINYINT(1) NOT NULL DEFAULT 0,
  confirmed_at VARCHAR(40) NULL,
  locked TINYINT(1) NOT NULL DEFAULT 0,
  locked_at VARCHAR(40) NULL,
  locked_by VARCHAR(191) NULL,
  history_id VARCHAR(96) NULL,
  exam_info_json LONGTEXT NOT NULL,
  form_config_json LONGTEXT NOT NULL,
  schedule_import_json LONGTEXT NOT NULL,
  filter_config_json LONGTEXT NOT NULL,
  matrix_data_json LONGTEXT NULL,
  manual_match_overrides_json LONGTEXT NOT NULL,
  leave_data_json LONGTEXT NULL,
  leave_match_overrides_json LONGTEXT NOT NULL,
  filter_result_json LONGTEXT NULL,
  assignment_seed INT NULL,
  assignment_generated_at VARCHAR(40) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS exam_shifts (
  id VARCHAR(96) NOT NULL,
  exam_id VARCHAR(96) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  exam_date VARCHAR(32) NOT NULL DEFAULT '',
  weekday VARCHAR(32) NOT NULL DEFAULT '',
  period_of_day VARCHAR(32) NOT NULL DEFAULT 'Sáng',
  subject VARCHAR(191) NOT NULL DEFAULT '',
  grade VARCHAR(64) NOT NULL DEFAULT '',
  start_time VARCHAR(32) NOT NULL DEFAULT '',
  end_time VARCHAR(32) NOT NULL DEFAULT '',
  room_count INT NOT NULL DEFAULT 1,
  room_list_json LONGTEXT NOT NULL,
  note TEXT NOT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'manual',
  confirmed TINYINT(1) NOT NULL DEFAULT 0,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_shifts_exam (exam_id, sort_order),
  CONSTRAINT fk_shifts_exam FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS shift_assignments (
  id VARCHAR(128) NOT NULL,
  exam_id VARCHAR(96) NOT NULL,
  shift_id VARCHAR(96) NOT NULL,
  teacher_id VARCHAR(96) NOT NULL DEFAULT '',
  assignment_type VARCHAR(32) NOT NULL DEFAULT 'room',
  room_name VARCHAR(64) NOT NULL DEFAULT '',
  slot_index INT NOT NULL DEFAULT 0,
  note TEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_assign_exam_shift (exam_id, shift_id),
  INDEX idx_assign_teacher (teacher_id),
  CONSTRAINT fk_assign_exam FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
  CONSTRAINT fk_assign_shift FOREIGN KEY (shift_id) REFERENCES exam_shifts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS assignment_plans (
  id VARCHAR(96) NOT NULL,
  exam_id VARCHAR(96) NOT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  note TEXT NOT NULL,
  saved_by VARCHAR(191) NOT NULL DEFAULT '',
  assignment_json LONGTEXT NOT NULL,
  summary_json LONGTEXT NOT NULL,
  saved_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_plans_exam FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS assignment_adjustments (
  id VARCHAR(96) NOT NULL,
  exam_id VARCHAR(96) NOT NULL,
  shift_id VARCHAR(96) NOT NULL DEFAULT '',
  user_name VARCHAR(191) NOT NULL DEFAULT '',
  role VARCHAR(32) NOT NULL DEFAULT '',
  detail TEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_adj_exam FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS exam_history (
  id VARCHAR(96) NOT NULL,
  exam_id VARCHAR(96) NOT NULL DEFAULT '',
  exam_name VARCHAR(255) NOT NULL DEFAULT '',
  council_name VARCHAR(255) NOT NULL DEFAULT '',
  school_year VARCHAR(64) NOT NULL DEFAULT '',
  saved_by VARCHAR(191) NOT NULL DEFAULT '',
  role VARCHAR(32) NOT NULL DEFAULT '',
  reason VARCHAR(255) NOT NULL DEFAULT '',
  locked TINYINT(1) NOT NULL DEFAULT 0,
  snapshot_json LONGTEXT NOT NULL,
  saved_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_history_saved (saved_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS activity_logs (
  id VARCHAR(96) NOT NULL,
  user_name VARCHAR(191) NOT NULL DEFAULT '',
  role VARCHAR(32) NOT NULL DEFAULT '',
  action VARCHAR(191) NOT NULL DEFAULT '',
  detail TEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (id),
  INDEX idx_logs_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sync_metadata (
  sync_key VARCHAR(96) NOT NULL,
  last_sync_at VARCHAR(40) NULL,
  direction VARCHAR(32) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT '',
  summary_json LONGTEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (sync_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS device_states (
  device_id VARCHAR(128) NOT NULL,
  revision INT NOT NULL DEFAULT 0,
  teacher_count INT NOT NULL DEFAULT 0,
  bundle_json LONGTEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (device_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
