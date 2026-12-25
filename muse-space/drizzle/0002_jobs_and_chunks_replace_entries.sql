DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  op TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  input_names_json TEXT NOT NULL DEFAULT '[]',
  input_blob_keys_json TEXT,
  blob_key TEXT,
  filename TEXT,
  file_size INTEGER,
  result_text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE job_chunks (
  job_id TEXT NOT NULL,
  file_index INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (job_id, file_index, chunk_index)
);
