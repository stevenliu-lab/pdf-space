import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per PDF job (the 14 pdf-space operations plus page preview).
// Uploaded inputs and the finished output live in ctx.blobs; the row
// tracks status/progress/result text for polling. Once the user takes
// the result (saves the file / copies the text) or abandons the job,
// the row, blobs and chunks are deleted immediately; a job nobody
// downloads is still swept 15 minutes after it last changed state.
export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  op: text("op").notNull(),
  paramsJson: text("params_json").notNull().default("{}"),
  status: text("status", {
    enum: ["uploading", "processing", "completed", "failed"],
  }).notNull(),
  progress: real("progress").notNull().default(0),
  message: text("message").notNull().default(""),
  inputNamesJson: text("input_names_json").notNull().default("[]"),
  inputBlobKeysJson: text("input_blob_keys_json"),
  blobKey: text("blob_key"),
  // Set when the user takes/abandons the result while the job is still
  // uploading or processing: the completion path then deletes
  // everything instead of storing the output for download.
  deleteAfterComplete: integer("delete_after_complete", { mode: "boolean" })
    .notNull()
    .default(false),
  filename: text("filename"),
  fileSize: integer("file_size"),
  resultText: text("result_text"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Base64 slices, used twice per job: first the client's upload chunks
// (fileIndex = which input file, assembled into input blobs, then
// deleted), then, on the large-file agent path, the finished file's
// slices (fileIndex = -1, assembled by completeJob).
export const jobChunks = sqliteTable(
  "job_chunks",
  {
    jobId: text("job_id").notNull(),
    fileIndex: integer("file_index").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    data: text("data").notNull(),
  },
  (table) => [primaryKey({ columns: [table.jobId, table.fileIndex, table.chunkIndex] })],
);
