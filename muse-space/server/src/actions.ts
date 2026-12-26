// PDF 萬用工具箱 actions — the pdf-space program
// (https://github.com/stevenliu-lab/pdf-space, server.py + index.html)
// mounted as typed actions: 14 operations in 5 categories plus page
// preview for organize.
//
// Uploads arrive as base64 chunks (appendUploadChunk, per input file)
// and are assembled into ctx.blobs by startTask. Jobs whose inputs total
// <= 6MB run synchronously in the privileged handler (server/src/
// privileged.ts runs the system python3 with server.py's ops embedded);
// larger inputs, or outputs too big to return through the privileged
// response, hand off to a background agent that downloads the input
// blobs on the host, imports OPS from ~/workspace/pdf-space/server.py,
// and delivers the finished file back in chunks — the same pattern as
// the ffmpeg 轉碼器 / yt-dlp 下載器 spaces.
//
// Temporary storage is deleted as soon as the user takes the result:
// the client calls deleteJob right after a successful save/copy (or
// when abandoning a finished job), which removes the output blob, any
// leftover input blobs/chunks and the row at once. Deleting a job that
// is still uploading/processing only sets deleteAfterComplete, and the
// completion path then discards everything instead of storing it. The
// 15-minute sweep (cleanupExpired, scheduled every 5 minutes, plus
// opportunistic cleanup on createJob/getJob) remains only as a
// fallback for results nobody ever downloads.
//
// Screen-state recovery: the client persists its job id + form options
// (localStorage) and resumes polling after a reload / app switch. When
// that local state is gone, getLatestJob (owner-only) hands back the
// most recent job so the page can re-attach. Jobs that stop reporting
// progress are marked failed (not silently deleted) so a restored page
// shows a retryable error instead of spinning forever.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, lt, ne, or } from "drizzle-orm";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

const OPS = [
  "merge", "split", "organize",
  "images_to_pdf", "pdf_to_images",
  "compress", "repair", "protect", "unlock",
  "extract_text", "ocr", "metadata_clean",
  "office_to_pdf", "pdf_to_word", "pdf_to_excel",
  "preview",
] as const;
type Op = (typeof OPS)[number];

// Ops that take exactly one input file; merge/images_to_pdf take many.
const SINGLE_FILE_OPS: ReadonlySet<Op> = new Set([
  "split", "organize", "pdf_to_images", "compress", "repair", "protect",
  "unlock", "extract_text", "ocr", "metadata_clean", "office_to_pdf",
  "pdf_to_word", "pdf_to_excel", "preview",
]);

const MAX_UPLOAD_BYTES = 128 * 1024 * 1024;
const RETENTION_MS = 15 * 60 * 1000;
// Stuck-job thresholds (no updatedAt movement): an upload appends a chunk
// every couple of MB, so 3 minutes of silence means the page died
// mid-upload. Direct (in-request) processing finishes or dies within the
// request limit and never reports progress, so progress 0 for 5 minutes
// is dead. The background-agent path only reports at start and while
// returning chunks, so a long OCR/Office job can be silent legitimately —
// give it 20 minutes before calling it stuck.
const STALE_UPLOADING_MS = 3 * 60 * 1000;
const STALE_DIRECT_MS = 5 * 60 * 1000;
const STALE_PROCESSING_MS = 20 * 60 * 1000;
// Inputs up to this total size run in the privileged handler; the base64
// round trip (inputs + output) stays under the daemon's truncation limit.
const DIRECT_MAX_INPUT_BYTES = 6_000_000;

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  zip: "application/zip",
  txt: "text/plain; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function inputExt(filename: string): string {
  const ext = filename.split(".").pop() ?? "";
  return /^[a-z0-9]{1,10}$/i.test(ext) ? ext.toLowerCase() : "dat";
}

function safeBasename(filename: string): string {
  const base = filename.replace(/\\/g, "/").split("/").pop() ?? "file";
  return base.replace(/[<>:\"/\\|?*\x00-\x1f]/g, "_").trim().slice(0, 120) || "file";
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

type Job = typeof schema.jobs.$inferSelect;

function inputBlobKeys(job: Job): string[] {
  if (!job.inputBlobKeysJson) return [];
  try {
    const parsed = JSON.parse(job.inputBlobKeysJson) as unknown;
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

// Remove everything a job left behind: input blobs, output blob,
// upload/output chunks and the row itself.
async function deleteJobArtifacts(ctx: Ctx, job: Job) {
  const db = ctx.db<typeof schema>();
  for (const key of inputBlobKeys(job)) await ctx.blobs.delete(key).catch(() => {});
  if (job.blobKey) await ctx.blobs.delete(job.blobKey).catch(() => {});
  await db.batch([
    db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, job.id)),
    db.delete(schema.jobs).where(eq(schema.jobs.id, job.id)),
  ]);
  ctx.invalidateQueries();
}

// Mark a stuck job failed and drop its inputs/chunks, but keep the row:
// a page that persisted this job id must see "failed, retry" rather than
// the job silently vanishing. The row itself expires 15 minutes later.
// A job the user already abandoned (deleteAfterComplete) is removed
// outright instead — nobody is coming back for its error message.
async function markStaleFailed(ctx: Ctx, job: Job, message: string) {
  if (job.deleteAfterComplete) {
    await deleteJobArtifacts(ctx, job);
    return;
  }
  const db = ctx.db<typeof schema>();
  for (const key of inputBlobKeys(job)) await ctx.blobs.delete(key).catch(() => {});
  await db.batch([
    db
      .update(schema.jobs)
      .set({ status: "failed", message, inputBlobKeysJson: null, updatedAt: new Date() })
      .where(eq(schema.jobs.id, job.id)),
    db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, job.id)),
  ]);
}

async function cleanupExpiredJobs(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  let changed = 0;
  // 1. Stuck jobs first: mark failed (retryable), never delete outright,
  //    so restored pages learn what happened.
  const active = await db
    .select()
    .from(schema.jobs)
    .where(or(eq(schema.jobs.status, "uploading"), eq(schema.jobs.status, "processing")));
  for (const job of active) {
    const silentMs = now - job.updatedAt.getTime();
    if (job.status === "uploading" && silentMs > STALE_UPLOADING_MS) {
      await markStaleFailed(ctx, job, "上傳中斷，請重新選擇檔案再試一次");
      changed++;
    } else if (job.status === "processing" && job.progress === 0 && silentMs > STALE_DIRECT_MS) {
      await markStaleFailed(ctx, job, "處理中斷或逾時，請重新上傳再試一次");
      changed++;
    } else if (job.status === "processing" && silentMs > STALE_PROCESSING_MS) {
      await markStaleFailed(ctx, job, "處理中斷或逾時，請重新上傳再試一次");
      changed++;
    }
  }
  // 2. Terminal jobs the user already took/abandoned are deleted at
  //    once (the completion path normally beats this sweep to it);
  //    the rest expire 15 minutes after they finished/failed, as a
  //    fallback for results nobody downloads.
  const cutoff = new Date(now - RETENTION_MS);
  const expired = await db
    .select()
    .from(schema.jobs)
    .where(
      and(
        or(eq(schema.jobs.status, "completed"), eq(schema.jobs.status, "failed")),
        or(
          eq(schema.jobs.deleteAfterComplete, true),
          lt(schema.jobs.updatedAt, cutoff),
        ),
      ),
    );
  for (const job of expired) {
    await deleteJobArtifacts(ctx, job);
    changed++;
  }
  if (changed > 0) ctx.invalidateQueries();
  return expired.length;
}

// Params as stored may contain the protect/unlock password; never hand
// it back to the client when restoring form state.
function sanitizedParamsJson(job: Job): string {
  try {
    const parsed = JSON.parse(job.paramsJson) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      const { password: _password, ...rest } = parsed;
      return JSON.stringify(rest);
    }
  } catch {
    // Fall through to empty params.
  }
  return "{}";
}

const jobSnapshotSchema = z.object({
  jobId: z.string(),
  op: z.string(),
  paramsJson: z.string(),
  inputNames: z.array(z.string()),
  status: z.enum(["uploading", "processing", "completed", "failed"]),
  progress: z.number(),
  message: z.string(),
  downloadUrl: z.string().nullable(),
  filename: z.string().nullable(),
  fileSize: z.number().nullable(),
  resultText: z.string().nullable(),
  startedAtMs: z.number(),
});

async function jobSnapshot(
  ctx: Ctx,
  job: Job,
): Promise<z.infer<typeof jobSnapshotSchema>> {
  let inputNames: string[] = [];
  try {
    const parsed = JSON.parse(job.inputNamesJson) as unknown;
    if (Array.isArray(parsed)) {
      inputNames = parsed.filter((n): n is string => typeof n === "string");
    }
  } catch {
    inputNames = [];
  }
  return {
    jobId: job.id,
    op: job.op,
    paramsJson: sanitizedParamsJson(job),
    inputNames,
    status: job.status,
    progress: job.progress,
    message: job.message,
    downloadUrl: job.blobKey ? await ctx.blobs.getUrl(job.blobKey) : null,
    filename: job.filename,
    fileSize: job.fileSize,
    resultText: job.resultText,
    startedAtMs: job.createdAt.getTime(),
  };
}

async function failJob(ctx: Ctx, jobId: string, error: string) {
  const db = ctx.db<typeof schema>();
  const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  // Already taken/abandoned: remove the row too, not just the inputs.
  if (job?.deleteAfterComplete) {
    await deleteJobArtifacts(ctx, job);
    return;
  }
  const inputKeys: string[] = job?.inputBlobKeysJson
    ? (JSON.parse(job.inputBlobKeysJson) as string[])
    : [];
  for (const key of inputKeys) await ctx.blobs.delete(key).catch(() => {});
  await db.batch([
    db
      .update(schema.jobs)
      .set({ status: "failed", message: error, inputBlobKeysJson: null, updatedAt: new Date() })
      .where(eq(schema.jobs.id, jobId)),
    db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, jobId)),
  ]);
  ctx.invalidateQueries();
}

// Large-file path: a background agent downloads the input blobs, runs the
// exact server.py ops from ~/workspace/pdf-space on the host, and returns
// the output through appendJobChunk/completeJob (or failJob).
async function startAgentTask(ctx: Ctx, job: Job, inputBlobKeys: string[]) {
  const inputNames = JSON.parse(job.inputNamesJson) as string[];
  const dir = `~/workspace/pdf-space/jobs/${job.id}`;
  const filesMeta = inputNames.map((name, index) => ({
    filename: name,
    path: `/home/hatch/workspace/pdf-space/jobs/${job.id}/in_${index}_${safeBasename(name)}`,
  }));
  const downloads: string[] = [];
  for (let index = 0; index < inputBlobKeys.length; index++) {
    const key = inputBlobKeys[index];
    const meta = filesMeta[index];
    if (!key || !meta) continue;
    const url = await ctx.blobs.getUrl(key, { expiresInSeconds: 6 * 60 * 60 });
    downloads.push(`curl -fsSL -o ${shellQuote(meta.path)} ${shellQuote(url)}`);
  }
  const manifest = JSON.stringify({
    op: job.op,
    params: JSON.parse(job.paramsJson) as unknown,
    files: filesMeta,
  });
  const runner = [
    "import sys, os, json",
    "sys.path.insert(0, os.path.expanduser('~/workspace/pdf-space'))",
    "import server",
    `manifest = json.loads(${JSON.stringify(manifest)})`,
    "files = [{'filename': e['filename'], 'data': open(e['path'], 'rb').read()} for e in manifest['files']]",
    "if manifest['op'] == 'preview':",
    "    preview = server.do_preview([e['path'] for e in manifest['files']])",
    "    result = {'status': 'error' if preview.get('error') else 'done', 'message': preview.get('error') or '預覽完成', 'filename': None, 'result_text': json.dumps(preview, ensure_ascii=False)}",
    "else:",
    "    job_id, _d = server.store.create()",
    "    try:",
    "        server.OPS[manifest['op']](job_id, files, manifest.get('params') or {})",
    "    except Exception as e:",
    "        server.store.error(job_id, '處理失敗：' + str(e))",
    "    j = server.store.get(job_id)",
    "    result = {'status': j.get('status'), 'message': j.get('message'), 'filename': j.get('filename'), 'result_text': j.get('result_text')}",
    `open(os.path.expanduser('${dir}/result.json'), 'w', encoding='utf-8').write(json.dumps(result, ensure_ascii=False))`,
    "print(json.dumps(result, ensure_ascii=False))",
  ].join("\n");
  const message = [
    `Process a PDF job for the PDF 萬用工具箱 space (slug: ${ctx.slug}) and deliver the result back through its actions. Work efficiently; do not ask the user anything. The operation is "${job.op}".`,
    ``,
    `1. Download the uploaded inputs: mkdir -p ${dir} && ${downloads.join(" && ")}`,
    `2. Call artifact action updateJobProgress on slug ${ctx.slug} with {"jobId":"${job.id}","progress":10,"message":"大檔案處理中"}.`,
    `3. Write this exact Python runner to ${dir}/run.py (use a quoted heredoc so nothing is expanded), then run: python3 ${dir}/run.py`,
    "```python",
    runner,
    "```",
    `4. Read ${dir}/result.json. If status is not "done", call action failJob with {"jobId":"${job.id}","message":<result message>} and stop.`,
    `5. If result filename is null (preview/text-only): call action completeJob with {"jobId":"${job.id}","totalChunks":0,"filename":null,"resultText":<result_text>,"message":<result message>} and stop.`,
    `6. Otherwise split the output file into 8MB pieces: cd ${dir} && split -b 8M <result filename> part-  (pieces are part-aa, part-ab, ... in order). For each piece in order, call action appendJobChunk with {"jobId":"${job.id}","index":<0-based index>,"totalChunks":<piece count>,"dataBase64":{"$file":"/home/hatch/workspace/pdf-space/jobs/${job.id}/<piece name>"}}.`,
    `7. Call action completeJob with {"jobId":"${job.id}","totalChunks":<piece count>,"filename":<basename of result filename>,"resultText":<result_text or null>,"message":<result message>}.`,
    `8. Delete ${dir}, then stop. Do not message the user; the space UI shows progress and the finished download.`,
  ].join("\n");
  const spawned = await ctx.agent.spawnTask(message, { dedupeKey: `pdf-${job.id}` });
  const db = ctx.db<typeof schema>();
  if (!spawned.ok) {
    await failJob(ctx, job.id, "背景處理啟動失敗，請再試一次");
    return {
      ok: false, pending: false, jobId: job.id,
      error: "背景處理啟動失敗，請再試一次",
      downloadUrl: null, filename: null, fileSize: null, resultText: null, message: "",
    };
  }
  await db
    .update(schema.jobs)
    .set({ status: "processing", progress: 5, message: "大檔案背景處理中", updatedAt: new Date() })
    .where(eq(schema.jobs.id, job.id));
  ctx.invalidateQueries();
  return {
    ok: true, pending: true, jobId: job.id, error: null,
    downloadUrl: null, filename: null, fileSize: null, resultText: null,
    message: "大檔案背景處理中",
  };
}

const taskResult = z.object({
  ok: z.boolean(),
  pending: z.boolean(),
  jobId: z.string().nullable(),
  error: z.string().nullable(),
  downloadUrl: z.string().nullable(),
  filename: z.string().nullable(),
  fileSize: z.number().nullable(),
  resultText: z.string().nullable(),
  message: z.string(),
});

// Health is checked through the privileged handler; cache briefly so page
// loads do not spawn LibreOffice every time.
let healthCache: { at: number; value: HealthValue } | null = null;
type HealthValue = {
  libreoffice: boolean;
  libreofficeVersion: string | null;
  notoCjk: boolean;
  pythonVersion: string | null;
  packages: Record<string, boolean>;
};

export const Actions = {
  health: defineAction({
    description: "檢查處理環境：LibreOffice 是否安裝（含版本）、Noto CJK 中文字型、Python 與 PDF 套件是否齊全。",
    request: z.object({}),
    response: z.object({
      libreoffice: z.boolean(),
      libreofficeVersion: z.string().nullable(),
      notoCjk: z.boolean(),
      pythonVersion: z.string().nullable(),
      packages: z.record(z.string(), z.boolean()),
    }),
    privileged: [privileged.runHealth],
    async handler(ctx): Promise<HealthValue> {
      if (healthCache && Date.now() - healthCache.at < 10 * 60 * 1000) {
        return healthCache.value;
      }
      const value = await ctx.executePrivileged(privileged.runHealth, {});
      healthCache = { at: Date.now(), value };
      return value;
    },
  }),

  createJob: defineAction({
    description: "建立 PDF 處理作業（操作、參數、檔案清單），回傳 jobId 供分段上傳。",
    request: z.object({
      op: z.enum(OPS),
      paramsJson: z.string().max(100_000).default("{}"),
      files: z
        .array(
          z.object({
            name: z.string().trim().min(1, "請選擇檔案").max(300),
            size: z.number().int().positive().max(MAX_UPLOAD_BYTES),
          }),
        )
        .min(1)
        .max(50),
    }),
    response: z.object({ jobId: z.string() }),
    async handler(ctx, args) {
      await cleanupExpiredJobs(ctx);
      const total = args.files.reduce((sum, f) => sum + f.size, 0);
      if (total > MAX_UPLOAD_BYTES) {
        throw new Error("上傳檔案總大小超過 128MB，請減少檔案數量或大小後再試");
      }
      if (SINGLE_FILE_OPS.has(args.op) && args.files.length !== 1) {
        throw new Error("這個功能一次只能處理一個檔案");
      }
      const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await ctx.db<typeof schema>().insert(schema.jobs).values({
        id: jobId,
        op: args.op,
        paramsJson: args.paramsJson,
        status: "uploading",
        progress: 0,
        message: "上傳中",
        inputNamesJson: JSON.stringify(args.files.map((f) => f.name)),
      });
      return { jobId };
    },
  }),

  appendUploadChunk: defineAction({
    description: "接收上傳檔案的一段 base64 切片（每段至多約 2MB 原始資料，fileIndex 指定第幾個檔案）。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      fileIndex: z.number().int().min(0).max(49),
      index: z.number().int().min(0).max(10000),
      dataBase64: z.string().min(1).max(4_000_000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.jobChunks)
        .values({
          jobId: args.jobId,
          fileIndex: args.fileIndex,
          chunkIndex: args.index,
          data: args.dataBase64,
        })
        .onConflictDoUpdate({
          target: [schema.jobChunks.jobId, schema.jobChunks.fileIndex, schema.jobChunks.chunkIndex],
          set: { data: args.dataBase64 },
        });
      await db
        .update(schema.jobs)
        .set({ updatedAt: new Date() })
        .where(eq(schema.jobs.id, args.jobId));
      return { ok: true };
    },
  }),

  startTask: defineAction({
    description:
      "組裝上傳完成的檔案並開始處理：小檔直接處理完回傳下載連結與文字結果，大檔改背景處理並回報 pending。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      chunksPerFile: z.array(z.number().int().min(1).max(10000)).min(1).max(50),
    }),
    response: taskResult,
    privileged: [privileged.runPdf],
    async handler(ctx, args): Promise<z.infer<typeof taskResult>> {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (!job) {
        return {
          ok: false, pending: false, jobId: null, error: "找不到此作業",
          downloadUrl: null, filename: null, fileSize: null, resultText: null, message: "",
        };
      }
      const fail = async (error: string) => {
        await failJob(ctx, job.id, error);
        return {
          ok: false, pending: false, jobId: job.id, error,
          downloadUrl: null, filename: null, fileSize: null, resultText: null, message: "",
        };
      };
      const inputNames = JSON.parse(job.inputNamesJson) as string[];
      if (args.chunksPerFile.length !== inputNames.length) {
        return fail("上傳不完整，請重新選擇檔案再試一次");
      }
      const inputs: { name: string; bytes: Uint8Array }[] = [];
      let totalSize = 0;
      for (let fileIndex = 0; fileIndex < inputNames.length; fileIndex++) {
        const chunks = await db
          .select()
          .from(schema.jobChunks)
          .where(
            and(
              eq(schema.jobChunks.jobId, job.id),
              eq(schema.jobChunks.fileIndex, fileIndex),
            ),
          )
          .orderBy(asc(schema.jobChunks.chunkIndex));
        if (chunks.length !== args.chunksPerFile[fileIndex]) {
          return fail("上傳不完整，請重新選擇檔案再試一次");
        }
        const parts = chunks.map((chunk) => base64ToBytes(chunk.data));
        const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.byteLength;
        }
        totalSize += size;
        inputs.push({ name: inputNames[fileIndex] ?? `file-${fileIndex}`, bytes });
      }
      if (totalSize === 0 || totalSize > MAX_UPLOAD_BYTES) {
        return fail("檔案大小不支援（總上限 128MB）");
      }
      const inputBlobKeys: string[] = [];
      for (let index = 0; index < inputs.length; index++) {
        const input = inputs[index];
        if (!input) continue;
        const key = `inputs/${job.id}/${index}.${inputExt(input.name)}`;
        await ctx.blobs.put(key, input.bytes, { contentType: "application/octet-stream" });
        inputBlobKeys.push(key);
      }
      await db.batch([
        db
          .update(schema.jobs)
          .set({
            status: "processing", progress: 0, message: "處理中",
            inputBlobKeysJson: JSON.stringify(inputBlobKeys), updatedAt: new Date(),
          })
          .where(eq(schema.jobs.id, job.id)),
        db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, job.id)),
      ]);
      ctx.invalidateQueries();
      const freshJob: Job = { ...job, inputBlobKeysJson: JSON.stringify(inputBlobKeys) };

      // The user may take/abandon the job while it is still processing
      // (deleteJob then only sets deleteAfterComplete). Re-read the row
      // at each completion point: if the flag is set, discard the
      // inputs/output and the row instead of storing anything.
      const discardIfAbandoned = async (): Promise<boolean> => {
        const [current] = await db
          .select()
          .from(schema.jobs)
          .where(eq(schema.jobs.id, job.id));
        if (!current?.deleteAfterComplete) return false;
        await deleteJobArtifacts(ctx, current);
        return true;
      };
      const discardedResult = {
        ok: true, pending: false, jobId: job.id, error: null,
        downloadUrl: null, filename: null, fileSize: null, resultText: null,
        message: "暫存已刪除",
      };

      if (totalSize > DIRECT_MAX_INPUT_BYTES) {
        if (await discardIfAbandoned()) return discardedResult;
        return startAgentTask(ctx, freshJob, inputBlobKeys);
      }
      let result;
      try {
        result = await ctx.executePrivileged(privileged.runPdf, {
          op: job.op as Op,
          paramsJson: job.paramsJson,
          files: inputs.map((input) => ({
            name: input.name,
            base64: bytesToBase64(input.bytes),
          })),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "未知錯誤";
        if (/truncated/i.test(message)) {
          return startAgentTask(ctx, freshJob, inputBlobKeys);
        }
        return fail(`處理失敗：${message}`);
      }
      if (result.tooLarge) {
        if (await discardIfAbandoned()) return discardedResult;
        return startAgentTask(ctx, freshJob, inputBlobKeys);
      }
      if (!result.ok) {
        return fail(result.error ?? "處理失敗");
      }
      if (await discardIfAbandoned()) return discardedResult;
      for (const key of inputBlobKeys) await ctx.blobs.delete(key).catch(() => {});
      if (!result.filename || result.base64 === null || result.fileSize === null) {
        // Preview / text-only result.
        await db
          .update(schema.jobs)
          .set({
            status: "completed", progress: 100, message: result.message,
            resultText: result.resultText, inputBlobKeysJson: null, updatedAt: new Date(),
          })
          .where(eq(schema.jobs.id, job.id));
        ctx.invalidateQueries();
        return {
          ok: true, pending: false, jobId: job.id, error: null,
          downloadUrl: null, filename: null, fileSize: null,
          resultText: result.resultText, message: result.message,
        };
      }
      const ext = inputExt(result.filename);
      const blobKey = `downloads/${job.id}.${ext}`;
      await ctx.blobs.put(blobKey, base64ToBytes(result.base64), {
        contentType: CONTENT_TYPES[ext] ?? "application/octet-stream",
      });
      await db
        .update(schema.jobs)
        .set({
          status: "completed", progress: 100, message: result.message,
          blobKey, filename: result.filename, fileSize: result.fileSize,
          resultText: result.resultText, inputBlobKeysJson: null, updatedAt: new Date(),
        })
        .where(eq(schema.jobs.id, job.id));
      ctx.invalidateQueries();
      return {
        ok: true, pending: false, jobId: job.id, error: null,
        downloadUrl: await ctx.blobs.getUrl(blobKey),
        filename: result.filename, fileSize: result.fileSize,
        resultText: result.resultText, message: result.message,
      };
    },
  }),

  getJob: defineAction({
    description:
      "查詢作業的狀態、進度與訊息；完成時附上成品下載連結與文字結果，並附操作、參數（不含密碼）與檔名供頁面重載後恢復表單。",
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: jobSnapshotSchema,
    async handler(ctx, args): Promise<z.infer<typeof jobSnapshotSchema>> {
      // Cleanup first: it may mark this very job failed for being stuck,
      // and the polling page should see that immediately.
      await cleanupExpiredJobs(ctx);
      const [job] = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, args.jobId));
      if (!job) {
        return {
          jobId: args.jobId, op: "", paramsJson: "{}", inputNames: [],
          status: "failed" as const, progress: 0,
          message: "找不到此作業，或暫存已刪除（下載完成後立刻刪除；沒下載的 15 分鐘後自動刪除）",
          downloadUrl: null, filename: null, fileSize: null, resultText: null,
          startedAtMs: Date.now(),
        };
      }
      return jobSnapshot(ctx, job);
    },
  }),

  getLatestJob: defineAction({
    description:
      "回傳最近一個 PDF 作業（操作、參數、檔名、狀態、完成檔案連結），讓遺失本地狀態的頁面接回任務；只回給空間擁有者。",
    request: z.object({}),
    response: z.object({ job: jobSnapshotSchema.nullable() }),
    async handler(ctx) {
      // The latest job reveals what was processed and hands out the
      // finished file, so it is owner-only. Guests of a shared copy
      // still recover their own state from their browser storage.
      if (!ctx.viewer?.isOwner) return { job: null };
      await cleanupExpiredJobs(ctx);
      const [job] = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.jobs)
        .where(
          and(
            ne(schema.jobs.op, "preview"),
            // Taken/abandoned jobs must not be resurrected here.
            eq(schema.jobs.deleteAfterComplete, false),
          ),
        )
        .orderBy(desc(schema.jobs.createdAt))
        .limit(1);
      if (!job) return { job: null };
      return { job: await jobSnapshot(ctx, job) };
    },
  }),

  updateJobProgress: defineAction({
    description: "背景處理 agent 回報進度百分比與訊息，供工具箱 UI 顯示。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      progress: z.number().min(0).max(100),
      message: z.string().max(500),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await ctx
        .db<typeof schema>()
        .update(schema.jobs)
        .set({ progress: args.progress, message: args.message, updatedAt: new Date() })
        .where(eq(schema.jobs.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  appendJobChunk: defineAction({
    description: "背景處理 agent 分段傳回成品檔案的 base64 切片（每段至多約 8MB）。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      index: z.number().int().min(0).max(10000),
      totalChunks: z.number().int().min(1).max(10000),
      dataBase64: z.string().min(1),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // The job may already be deleted (taken/abandoned): never leave
      // orphan output chunks behind for a row that no longer exists.
      const [job] = await db
        .select({ id: schema.jobs.id })
        .from(schema.jobs)
        .where(eq(schema.jobs.id, args.jobId));
      if (!job) return { ok: false };
      await db
        .insert(schema.jobChunks)
        .values({ jobId: args.jobId, fileIndex: -1, chunkIndex: args.index, data: args.dataBase64 })
        .onConflictDoUpdate({
          target: [schema.jobChunks.jobId, schema.jobChunks.fileIndex, schema.jobChunks.chunkIndex],
          set: { data: args.dataBase64 },
        });
      await db
        .update(schema.jobs)
        .set({
          progress: 90 + (9 * (args.index + 1)) / args.totalChunks,
          message: `傳送檔案中 ${args.index + 1}/${args.totalChunks}`,
          updatedAt: new Date(),
        })
        .where(eq(schema.jobs.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  completeJob: defineAction({
    description: "背景處理 agent 傳完所有切片後呼叫：組裝成品存入 blob 並標記作業完成（totalChunks 0 表示只有文字結果）。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      totalChunks: z.number().int().min(0).max(10000),
      filename: z.string().min(1).max(300).nullable(),
      resultText: z.string().max(5_000_000).nullable().optional(),
      message: z.string().max(1000).optional(),
    }),
    response: z.object({ ok: z.boolean(), fileSize: z.number().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (!job) return { ok: false, fileSize: null };
      // Taken/abandoned while the agent worked: discard the returned
      // output, the inputs and the row instead of storing the file.
      if (job.deleteAfterComplete) {
        await deleteJobArtifacts(ctx, job);
        return { ok: true, fileSize: null };
      }
      const inputKeys: string[] = job.inputBlobKeysJson
        ? (JSON.parse(job.inputBlobKeysJson) as string[])
        : [];
      let blobKey: string | null = null;
      let fileSize: number | null = null;
      if (args.totalChunks > 0 && args.filename) {
        const chunks = await db
          .select()
          .from(schema.jobChunks)
          .where(
            and(
              eq(schema.jobChunks.jobId, args.jobId),
              eq(schema.jobChunks.fileIndex, -1),
            ),
          )
          .orderBy(asc(schema.jobChunks.chunkIndex));
        if (chunks.length !== args.totalChunks) {
          return { ok: false, fileSize: null };
        }
        const parts = chunks.map((chunk) => base64ToBytes(chunk.data));
        fileSize = parts.reduce((sum, part) => sum + part.byteLength, 0);
        const bytes = new Uint8Array(fileSize);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.byteLength;
        }
        const ext = inputExt(args.filename);
        blobKey = `downloads/${args.jobId}.${ext}`;
        await ctx.blobs.put(blobKey, bytes, {
          contentType: CONTENT_TYPES[ext] ?? "application/octet-stream",
        });
      }
      for (const key of inputKeys) await ctx.blobs.delete(key).catch(() => {});
      await db.batch([
        db
          .update(schema.jobs)
          .set({
            status: "completed", progress: 100,
            message: args.message ?? "處理完成",
            blobKey, filename: args.filename, fileSize,
            resultText: args.resultText ?? null,
            inputBlobKeysJson: null, updatedAt: new Date(),
          })
          .where(eq(schema.jobs.id, args.jobId)),
        db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, args.jobId)),
      ]);
      ctx.invalidateQueries();
      return { ok: true, fileSize };
    },
  }),

  failJob: defineAction({
    description: "背景處理 agent 回報處理失敗與原因。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      message: z.string().min(1).max(1000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await failJob(ctx, args.jobId, args.message);
      return { ok: true };
    },
  }),

  deleteJob: defineAction({
    description:
      "下載完成（存檔/複製文字）或放棄作業後立刻刪除暫存：成品、上傳檔、切片與紀錄一併移除，不等 15 分鐘；還在上傳/處理中的作業改標記為完成即刪。",
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: z.object({ deleted: z.boolean(), scheduled: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, args.jobId));
      // Already gone counts as deleted: the caller just saved the file
      // and wants the temporary copy removed.
      if (!job) return { deleted: true, scheduled: false };
      if (job.status === "uploading" || job.status === "processing") {
        await db
          .update(schema.jobs)
          .set({ deleteAfterComplete: true, updatedAt: new Date() })
          .where(eq(schema.jobs.id, args.jobId));
        ctx.invalidateQueries();
        return { deleted: false, scheduled: true };
      }
      await deleteJobArtifacts(ctx, job);
      return { deleted: true, scheduled: false };
    },
  }),

  cleanupExpired: defineAction({
    description:
      "清理作業備援：卡死無進度的標記失敗可重試，已取走/放棄的立刻刪除，完成/失敗超過 15 分鐘仍未下載的刪除上傳檔、成品與紀錄（排程每 5 分鐘自動執行）。",
    request: z.object({}),
    response: z.object({ deleted: z.number() }),
    async handler(ctx) {
      return { deleted: await cleanupExpiredJobs(ctx) };
    },
  }),
} satisfies ActionsModule;
