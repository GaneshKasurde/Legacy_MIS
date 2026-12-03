-- Apply only to this project's new, separate D1 database.
CREATE TABLE IF NOT EXISTS "legacy_automotive__app_users" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'viewer',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS "legacy_automotive__app_export_permissions" (
  email TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  formats_json TEXT NOT NULL DEFAULT '[]',
  pages_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS "legacy_automotive__app_access_sessions" (
  email TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  browser TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  signed_in_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS "legacy_automotive__app_access_session_barrier" (
  email TEXT PRIMARY KEY,
  issued_after INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS "legacy_automotive__app_access_audit" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor_email TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_email TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'server',
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS "idx_access_audit_at" ON "legacy_automotive__app_access_audit" (at DESC);
CREATE TABLE IF NOT EXISTS "legacy_automotive__app_access_policy_lock" (
  key TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
INSERT OR IGNORE INTO "legacy_automotive__app_users" (email,name,role,is_active)
VALUES ('insights@lodhaglobal.com','Owner','owner',1);
