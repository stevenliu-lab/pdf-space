// PDF 萬用工具箱 — port of ~/workspace/pdf-space/index.html:
// 五大分類分頁（整理／圖片互轉／壓縮安全／文字OCR／Office轉換）→
// 選功能 → 上傳（點選/拖放，分段上傳進度）→ 處理進度 →
// 文字結果一鍵複製 / 成品手機分享存檔。頁面重排先抓縮圖預覽，
// 左轉/右轉/刪除/上移/下移後再送出。
//
// 畫面狀態持久化：分類、功能、選項（密碼除外）、檔名、任務編號與
// 重排預覽編號/調整存在 localStorage，頁面重新載入、切換 App、離開
// 再回來都會恢復並繼續輪詢，完成後下載按鈕還在。localStorage 被清
// 掉時，改向伺服器問最近一個任務（getLatestJob，只回給空間擁有者）
// 接回來。卡死無進度的任務由伺服器標記失敗，這裡顯示錯誤可重試。
//
// 暫存即刪：存檔成功（分享完成/瀏覽器下載）或複製文字成功後，立刻
// 呼叫 deleteJob 刪掉伺服器上的成品與任務紀錄，不等 15 分鐘；切換
// 功能、重選檔案、清除任務等放棄動作也一樣刪。沒下載的結果才靠
// 伺服器 15 分鐘清理備援。刪除後畫面保留本機副本（已抓到瀏覽器
// 記憶體的檔案與文字），重載頁面就無法再下載。

import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { SafeAreaTopScrim, bytesToBase64 } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";

type Op =
  | "merge" | "split" | "organize"
  | "images_to_pdf" | "pdf_to_images"
  | "compress" | "repair" | "protect" | "unlock"
  | "extract_text" | "ocr" | "metadata_clean"
  | "office_to_pdf" | "pdf_to_word" | "pdf_to_excel";

interface OpDef {
  op: Op;
  label: string;
  accept: string;
  multiple: boolean;
  hint: string;
}

const TABS: { id: string; label: string; ops: OpDef[] }[] = [
  {
    id: "arrange",
    label: "整理",
    ops: [
      { op: "merge", label: "多檔合併", accept: ".pdf", multiple: true, hint: "選多個 PDF，依選擇順序合併成一個" },
      { op: "split", label: "拆分提取", accept: ".pdf", multiple: false, hint: "提取指定頁碼，或每頁拆成獨立 PDF 打包" },
      { op: "organize", label: "頁面重排", accept: ".pdf", multiple: false, hint: "看縮圖調整順序、旋轉或刪除頁面" },
    ],
  },
  {
    id: "image",
    label: "圖片互轉",
    ops: [
      { op: "images_to_pdf", label: "圖片轉 PDF", accept: "image/*,.heic,.heif", multiple: true, hint: "多張圖片（含 HEIC）依序合成一個 PDF" },
      { op: "pdf_to_images", label: "PDF 轉圖片", accept: ".pdf", multiple: false, hint: "每頁匯出 PNG/JPG，打包成 zip" },
    ],
  },
  {
    id: "secure",
    label: "壓縮安全",
    ops: [
      { op: "compress", label: "瘦身壓縮", accept: ".pdf", multiple: false, hint: "三段壓縮：輕度／中度（推薦）／極限" },
      { op: "repair", label: "修復損壞 PDF", accept: ".pdf", multiple: false, hint: "重建損壞的 PDF 結構" },
      { op: "protect", label: "加密上鎖", accept: ".pdf", multiple: false, hint: "用 AES-256 設定開啟密碼" },
      { op: "unlock", label: "解除密碼", accept: ".pdf", multiple: false, hint: "輸入正確密碼後移除保護" },
      { op: "metadata_clean", label: "清除隱藏資訊", accept: ".pdf", multiple: false, hint: "清除作者、標題、建立工具等中繼資料" },
    ],
  },
  {
    id: "text",
    label: "文字 OCR",
    ops: [
      { op: "extract_text", label: "提取文字", accept: ".pdf", multiple: false, hint: "擷取電子版 PDF 的全部文字" },
      { op: "ocr", label: "掃描檔 OCR", accept: ".pdf", multiple: false, hint: "離線辨識掃描檔的繁中與英文" },
    ],
  },
  {
    id: "office",
    label: "Office 轉換",
    ops: [
      { op: "office_to_pdf", label: "Office 轉 PDF", accept: ".docx,.doc,.xlsx,.xls,.pptx,.ppt", multiple: false, hint: "Word/Excel/PowerPoint 轉不跑版 PDF" },
      { op: "pdf_to_word", label: "PDF 轉 Word", accept: ".pdf", multiple: false, hint: "轉成可編輯的 .docx" },
      { op: "pdf_to_excel", label: "PDF 表格轉 Excel", accept: ".pdf", multiple: false, hint: "偵測表格匯出多工作表 .xlsx" },
    ],
  },
];

const MAX_UPLOAD_BYTES = 128 * 1024 * 1024;
const CHUNK_BYTES = 2 * 1024 * 1024;

type TaskResult = ApiResponse<typeof api, "startTask">;
type Phase = "idle" | "uploading" | "processing" | "done" | "error";

interface OrganizePage {
  index: number;
  rotation: number;
  deleted: boolean;
  thumb: string;
}

type SplitMode = "extract" | "each";
type ImgFormat = "png" | "jpg";
type ImgDpi = "150" | "300";
type CompressLevel = "light" | "medium" | "extreme";

interface PageAdjustment {
  index: number;
  rotation: number;
  deleted: boolean;
}

interface PersistedState {
  tabId: string;
  op: Op;
  splitMode: SplitMode;
  splitRanges: string;
  imgFormat: ImgFormat;
  imgDpi: ImgDpi;
  compressLevel: CompressLevel;
  fileNames: string[];
  jobId: string | null;
  previewJobId: string | null;
  // A job the user cleared (or that expired) must not be resurrected by
  // the server-side latest-job recovery on the next load.
  dismissedJobId: string | null;
  organizeAdjustments: PageAdjustment[];
}

const STORAGE_KEY = "pdf-toolbox-state-v1";
const ALL_OPS: Op[] = TABS.flatMap((t) => t.ops.map((o) => o.op));

function tabIdForOp(op: Op): string {
  return TABS.find((t) => t.ops.some((o) => o.op === op))?.id ?? TABS[0]!.id;
}

function loadPersistedState(): PersistedState {
  const fallback: PersistedState = {
    tabId: "arrange",
    op: "merge",
    splitMode: "extract",
    splitRanges: "",
    imgFormat: "png",
    imgDpi: "150",
    compressLevel: "medium",
    fileNames: [],
    jobId: null,
    previewJobId: null,
    dismissedJobId: null,
    organizeAdjustments: [],
  };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    const op = ALL_OPS.includes(parsed.op as Op) ? (parsed.op as Op) : "merge";
    return {
      tabId: tabIdForOp(op),
      op,
      splitMode: parsed.splitMode === "each" ? "each" : "extract",
      splitRanges: typeof parsed.splitRanges === "string" ? parsed.splitRanges : "",
      imgFormat: parsed.imgFormat === "jpg" ? "jpg" : "png",
      imgDpi: parsed.imgDpi === "300" ? "300" : "150",
      compressLevel:
        parsed.compressLevel === "light" || parsed.compressLevel === "extreme"
          ? parsed.compressLevel
          : "medium",
      fileNames: Array.isArray(parsed.fileNames)
        ? parsed.fileNames.filter((n): n is string => typeof n === "string")
        : [],
      jobId: typeof parsed.jobId === "string" && parsed.jobId ? parsed.jobId : null,
      previewJobId:
        typeof parsed.previewJobId === "string" && parsed.previewJobId
          ? parsed.previewJobId
          : null,
      dismissedJobId:
        typeof parsed.dismissedJobId === "string" && parsed.dismissedJobId
          ? parsed.dismissedJobId
          : null,
      organizeAdjustments: Array.isArray(parsed.organizeAdjustments)
        ? parsed.organizeAdjustments.filter(
            (a): a is PageAdjustment =>
              !!a &&
              typeof a.index === "number" &&
              typeof a.rotation === "number" &&
              typeof a.deleted === "boolean",
          )
        : [],
    };
  } catch {
    return fallback;
  }
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function chunkToBase64(file: File, start: number, end: number): Promise<string> {
  const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
  return bytesToBase64(bytes);
}

export function App() {
  // Read once on mount; every change below is written back by the persist
  // effect, so a reload / app switch restores exactly where the user left.
  const [restored] = useState<PersistedState>(loadPersistedState);
  const [tabId, setTabId] = useState(restored.tabId);
  const [op, setOp] = useState<Op>(restored.op);
  const [files, setFiles] = useState<File[]>([]);
  const [fileNames, setFileNames] = useState<string[]>(restored.fileNames);
  const [phase, setPhase] = useState<Phase>(restored.jobId ? "processing" : "idle");
  const [uploadPct, setUploadPct] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [result, setResult] = useState<TaskResult | null>(null);
  const [pendingJobId, setPendingJobId] = useState<string | null>(restored.jobId);
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(restored.dismissedJobId);
  const [dragover, setDragover] = useState(false);
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Once the user touches the form, a late latest-job recovery / server
  // sync must not overwrite what they picked.
  const interactedRef = useRef(false);
  const adoptedLatestRef = useRef(false);
  const syncedJobRef = useRef<string | null>(null);
  const appliedPreviewRef = useRef<string | null>(null);
  // Job ids already sent to deleteJob, so save/copy/abandon paths never
  // delete the same job twice.
  const claimedJobIdsRef = useRef<Set<string>>(new Set());
  const [tempDeleted, setTempDeleted] = useState(false);
  const [saveFetchFailed, setSaveFetchFailed] = useState(false);

  // Options (password is deliberately never persisted)
  const [splitMode, setSplitMode] = useState<SplitMode>(restored.splitMode);
  const [splitRanges, setSplitRanges] = useState(restored.splitRanges);
  const [imgFormat, setImgFormat] = useState<ImgFormat>(restored.imgFormat);
  const [imgDpi, setImgDpi] = useState<ImgDpi>(restored.imgDpi);
  const [compressLevel, setCompressLevel] = useState<CompressLevel>(restored.compressLevel);
  const [password, setPassword] = useState("");

  // Organize
  const [organizePages, setOrganizePages] = useState<OrganizePage[]>([]);
  const [savedAdjustments, setSavedAdjustments] = useState<PageAdjustment[]>(
    restored.organizeAdjustments,
  );
  const [previewState, setPreviewState] = useState<"idle" | "loading" | "ready" | "error">(
    restored.previewJobId && restored.op === "organize" ? "loading" : "idle",
  );
  const [previewJobId, setPreviewJobId] = useState<string | null>(
    restored.op === "organize" ? restored.previewJobId : null,
  );

  // Persist form + job state on every change.
  useEffect(() => {
    try {
      const state: PersistedState = {
        tabId,
        op,
        splitMode,
        splitRanges,
        imgFormat,
        imgDpi,
        compressLevel,
        fileNames,
        jobId: pendingJobId,
        previewJobId,
        dismissedJobId,
        organizeAdjustments:
          organizePages.length > 0
            ? organizePages.map((p) => ({
                index: p.index,
                rotation: p.rotation,
                deleted: p.deleted,
              }))
            : savedAdjustments,
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage unavailable (private mode / cleared): the server-side
      // latest-job recovery below is the fallback.
    }
  }, [
    tabId, op, splitMode, splitRanges, imgFormat, imgDpi, compressLevel,
    fileNames, pendingJobId, previewJobId, dismissedJobId, organizePages,
    savedAdjustments,
  ]);

  // Prepared download file (fetched on completion so the save tap can act
  // synchronously inside the user gesture, same as yt-dlp/ffmpeg spaces).
  const [preparedFile, setPreparedFile] = useState<File | null>(null);
  const [prepareState, setPrepareState] = useState<"idle" | "loading" | "ready" | "failed">("idle");

  const tab = TABS.find((t) => t.id === tabId) ?? TABS[0]!;
  const opDef = tab.ops.find((o) => o.op === op) ?? tab.ops[0]!;
  const busy = phase === "uploading" || phase === "processing" || previewState === "loading";

  const health = useQuery({ queryKey: ["health"], queryFn: () => api.health({}) });

  const job = useQuery({
    queryKey: ["job", pendingJobId],
    queryFn: () => api.getJob({ jobId: pendingJobId ?? "" }),
    enabled: pendingJobId !== null,
    // Poll until a terminal state; this resumes automatically after a
    // reload because pendingJobId is restored from localStorage.
    refetchInterval: (query) =>
      query.state.data?.status === "completed" || query.state.data?.status === "failed"
        ? false
        : 2000,
    refetchOnWindowFocus: true,
  });
  const jobData = pendingJobId !== null ? job.data : undefined;
  const refetchJob = job.refetch;

  const previewJob = useQuery({
    queryKey: ["preview-job", previewJobId],
    queryFn: () => api.getJob({ jobId: previewJobId ?? "" }),
    enabled: previewJobId !== null,
    refetchInterval: (query) =>
      query.state.data?.status === "completed" || query.state.data?.status === "failed"
        ? false
        : 2000,
    refetchOnWindowFocus: true,
  });
  const refetchPreview = previewJob.refetch;

  // Returning from another app: timers may have been throttled while
  // away, so refresh job state immediately when the page is visible.
  useEffect(() => {
    if (pendingJobId === null && previewJobId === null) return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (pendingJobId !== null) void refetchJob();
      if (previewJobId !== null) void refetchPreview();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [pendingJobId, previewJobId, refetchJob, refetchPreview]);

  // Apply restored/adopted job params to the form options (password is
  // never sent back by the server, so it stays blank after a reload).
  function applyJobParams(paramsJson: string) {
    try {
      const params = JSON.parse(paramsJson) as Record<string, unknown>;
      if (params.mode === "each" || params.mode === "extract") {
        setSplitMode(params.mode);
      }
      if (typeof params.ranges === "string") setSplitRanges(params.ranges);
      if (params.format === "png" || params.format === "jpg") setImgFormat(params.format);
      if (params.dpi === 150 || params.dpi === 300) {
        setImgDpi(String(params.dpi) as ImgDpi);
      }
      if (
        params.level === "light" ||
        params.level === "medium" ||
        params.level === "extreme"
      ) {
        setCompressLevel(params.level);
      }
      if (Array.isArray(params.order)) {
        const rotations =
          params.rotations && typeof params.rotations === "object"
            ? (params.rotations as Record<string, unknown>)
            : {};
        setSavedAdjustments(
          params.order
            .filter((n): n is number => typeof n === "number")
            .map((index) => ({
              index,
              rotation: typeof rotations[index] === "number" ? rotations[index] : 0,
              deleted: false,
            })),
        );
      }
    } catch {
      // Unparseable params: keep the restored form as-is.
    }
  }

  // Server-side recovery: no persisted job id (storage cleared, new
  // device, or the page died before createJob returned) — adopt the
  // most recent job and rebuild the form around it.
  const latestJob = useQuery({
    queryKey: ["latestJob"],
    queryFn: () => api.getLatestJob({}),
    enabled: restored.jobId === null && restored.previewJobId === null,
    staleTime: Infinity,
    retry: false,
  });
  useEffect(() => {
    const recovered = latestJob.data?.job;
    if (!recovered || adoptedLatestRef.current || interactedRef.current) return;
    if (recovered.jobId === dismissedJobId) return;
    if (!ALL_OPS.includes(recovered.op as Op)) return;
    adoptedLatestRef.current = true;
    const recoveredOp = recovered.op as Op;
    setTabId(tabIdForOp(recoveredOp));
    setOp(recoveredOp);
    applyJobParams(recovered.paramsJson);
    setFileNames(recovered.inputNames);
    setPendingJobId(recovered.jobId);
    setPhase(
      recovered.status === "completed"
        ? "done"
        : recovered.status === "failed"
          ? "error"
          : "processing",
    );
    if (recovered.status === "failed") setError(recovered.message || "處理失敗");
    // applyJobParams only calls stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestJob.data, dismissedJobId]);

  // A restored job id alone is enough to rebuild the form from the
  // server's copy of the job (once per job, never overwriting input).
  useEffect(() => {
    if (!jobData || pendingJobId === null || syncedJobRef.current === pendingJobId) return;
    syncedJobRef.current = pendingJobId;
    if (interactedRef.current) return;
    if (ALL_OPS.includes(jobData.op as Op)) {
      setTabId(tabIdForOp(jobData.op as Op));
      setOp(jobData.op as Op);
    }
    applyJobParams(jobData.paramsJson);
    if (jobData.inputNames.length > 0) setFileNames(jobData.inputNames);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobData, pendingJobId]);

  useEffect(() => {
    if (!jobData) return;
    if (jobData.status === "completed") setPhase("done");
    else if (jobData.status === "failed") {
      // The finished file is deleted right after download (or 15
      // minutes after completion if never downloaded). If the restored
      // job is gone, drop it (remembered as dismissed) instead of
      // resurrecting the same error on every load.
      if (jobData.message.includes("找不到此作業") && pendingJobId !== null) {
        setDismissedJobId(pendingJobId);
        setPendingJobId(null);
        setResult(null);
        setPhase("idle");
      } else {
        setPhase("error");
      }
      setError(jobData.message || "處理失敗");
    } else {
      // uploading / processing (possibly restored mid-flight): keep the
      // progress UI up unless this page is actively uploading right now.
      setPhase((prev) => (prev === "uploading" ? prev : "processing"));
    }
  }, [jobData, pendingJobId]);

  useEffect(() => {
    const data = previewJobId !== null ? previewJob.data : undefined;
    if (!data || previewJobId === null) return;
    if (data.status === "completed" && data.resultText) {
      if (appliedPreviewRef.current === previewJobId) return;
      appliedPreviewRef.current = previewJobId;
      try {
        const parsed = JSON.parse(data.resultText) as {
          pages?: { index: number; thumb: string }[];
          error?: string;
        };
        if (parsed.error) throw new Error(parsed.error);
        const thumbs = new Map((parsed.pages ?? []).map((p) => [p.index, p.thumb]));
        // Re-apply the persisted order/rotation/deleted adjustments on
        // top of the freshly fetched thumbnails.
        if (savedAdjustments.length > 0) {
          const adjusted = savedAdjustments
            .filter((a) => thumbs.has(a.index))
            .map((a) => ({ ...a, thumb: thumbs.get(a.index) ?? "" }));
          const seen = new Set(adjusted.map((a) => a.index));
          const rest = (parsed.pages ?? [])
            .filter((p) => !seen.has(p.index))
            .map((p) => ({ index: p.index, rotation: 0, deleted: true, thumb: p.thumb }));
          setOrganizePages([...adjusted, ...rest]);
        } else {
          setOrganizePages(
            (parsed.pages ?? []).map((p) => ({
              index: p.index, rotation: 0, deleted: false, thumb: p.thumb,
            })),
          );
        }
        setPreviewState("ready");
      } catch (e) {
        setPreviewState("error");
        setError(e instanceof Error ? e.message : "預覽解析失敗，請重新選擇檔案");
        setPreviewJobId(null);
        setSavedAdjustments([]);
      }
    } else if (data.status === "failed" && previewState === "loading") {
      setPreviewState("error");
      setError(data.message || "預覽失敗，請重新選擇檔案");
      setPreviewJobId(null);
      setSavedAdjustments([]);
    }
  }, [previewJob.data, previewJobId, previewState, savedAdjustments]);

  const startedAtMs = jobData?.startedAtMs ?? null;
  useEffect(() => {
    if (phase !== "processing") return;
    const started = startedAtMs ?? Date.now();
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [phase, startedAtMs]);

  const completed = phase === "done" || jobData?.status === "completed";
  const downloadUrl = result?.downloadUrl ?? jobData?.downloadUrl ?? null;
  const downloadFilename = result?.filename ?? jobData?.filename ?? null;
  const downloadSize = result?.fileSize ?? jobData?.fileSize ?? null;
  const resultText = result?.resultText ?? jobData?.resultText ?? null;
  const doneMessage = result?.message || jobData?.message || "處理完成";

  useEffect(() => {
    if (!downloadUrl || (downloadSize !== null && downloadSize > 64 * 1024 * 1024)) {
      setPreparedFile(null);
      setPrepareState("idle");
      return;
    }
    const controller = new AbortController();
    setPreparedFile(null);
    setPrepareState("loading");
    fetch(downloadUrl, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("fetch failed");
        const blob = await res.blob();
        setPreparedFile(
          new File([blob], downloadFilename ?? "result", {
            type: blob.type || "application/octet-stream",
          }),
        );
        setPrepareState("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setPrepareState("failed");
      });
    return () => controller.abort();
  }, [downloadUrl, downloadFilename, downloadSize]);

  // Fire-and-forget server-side deletion for abandoned jobs (switching
  // op, picking new files, clearing state). A job still processing is
  // only flagged by the server and discarded when it finishes.
  function deleteJobQuietly(jobId: string | null) {
    if (!jobId || claimedJobIdsRef.current.has(jobId)) return;
    claimedJobIdsRef.current.add(jobId);
    api.deleteJob({ jobId }).catch(() => {
      // The 15-minute server sweep is the fallback.
    });
  }

  // The user just took the result (saved the file / copied the text):
  // delete the server-side temporary copy right away. The on-screen
  // result stays usable from browser memory, so snapshot it locally
  // before dropping the job id that feeds it.
  async function claimDelete() {
    const jobId = pendingJobId ?? result?.jobId ?? null;
    if (!jobId || claimedJobIdsRef.current.has(jobId)) return;
    claimedJobIdsRef.current.add(jobId);
    if (!result && jobData) {
      setResult({
        ok: true,
        pending: false,
        jobId,
        error: null,
        downloadUrl: jobData.downloadUrl,
        filename: jobData.filename,
        fileSize: jobData.fileSize,
        resultText: jobData.resultText,
        message: jobData.message,
      });
    }
    try {
      await api.deleteJob({ jobId });
      setTempDeleted(true);
      setDismissedJobId(jobId);
      setPendingJobId(null);
    } catch {
      claimedJobIdsRef.current.delete(jobId);
      setError("已儲存，但伺服器暫存刪除失敗，將於 15 分鐘後自動刪除");
    }
  }

  function resetResult() {
    // Abandoning a job deletes its server-side temporary copy now,
    // instead of leaving it for the 15-minute sweep.
    deleteJobQuietly(pendingJobId ?? result?.jobId ?? null);
    if (pendingJobId) setDismissedJobId(pendingJobId);
    setResult(null);
    setPendingJobId(null);
    setPhase("idle");
    setError("");
    setCopied(false);
    setTempDeleted(false);
    setSaveFetchFailed(false);
  }

  function clearJobState() {
    interactedRef.current = true;
    resetResult();
    setFileNames([]);
  }

  function clearPreview() {
    interactedRef.current = true;
    deleteJobQuietly(previewJobId);
    setOrganizePages([]);
    setSavedAdjustments([]);
    setPreviewState("idle");
    setPreviewJobId(null);
    appliedPreviewRef.current = null;
    setFiles([]);
    setFileNames([]);
    setError("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function selectTab(nextTabId: string) {
    const nextTab = TABS.find((t) => t.id === nextTabId) ?? TABS[0]!;
    setTabId(nextTabId);
    selectOp(nextTab.ops[0]!.op);
  }

  function selectOp(nextOp: Op) {
    interactedRef.current = true;
    deleteJobQuietly(previewJobId);
    setOp(nextOp);
    setFiles([]);
    setFileNames([]);
    setOrganizePages([]);
    setSavedAdjustments([]);
    setPreviewState("idle");
    setPreviewJobId(null);
    appliedPreviewRef.current = null;
    setPassword("");
    resetResult();
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  async function uploadAndRun(
    runOp: Op | "preview",
    runFiles: File[],
    params: Record<string, unknown>,
    onProgress: (pct: number) => void,
    onUploaded?: () => void,
    onJobCreated?: (jobId: string) => void,
  ): Promise<TaskResult> {
    const { jobId } = await api.createJob({
      op: runOp,
      paramsJson: JSON.stringify(params),
      files: runFiles.map((f) => ({ name: f.name, size: f.size })),
    });
    // Persist the job id immediately: if the page reloads or the app is
    // switched away mid-upload/processing, the restored page resumes
    // polling this job instead of showing a blank form.
    onJobCreated?.(jobId);
    const totalBytes = runFiles.reduce((sum, f) => sum + f.size, 0);
    let sentBytes = 0;
    const chunksPerFile: number[] = [];
    for (let fileIndex = 0; fileIndex < runFiles.length; fileIndex++) {
      const file = runFiles[fileIndex]!;
      const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));
      chunksPerFile.push(totalChunks);
      for (let index = 0; index < totalChunks; index++) {
        const start = index * CHUNK_BYTES;
        const end = Math.min(file.size, start + CHUNK_BYTES);
        const dataBase64 = await chunkToBase64(file, start, end);
        await api.appendUploadChunk({ jobId, fileIndex, index, dataBase64 });
        sentBytes += end - start;
        onProgress(Math.round((sentBytes / totalBytes) * 100));
      }
    }
    onUploaded?.();
    return api.startTask({ jobId, chunksPerFile });
  }

  const runMutation = useMutation({
    mutationFn: async (input: { runOp: Op; runFiles: File[]; params: Record<string, unknown> }) => {
      const data = await uploadAndRun(
        input.runOp,
        input.runFiles,
        input.params,
        setUploadPct,
        () => setPhase("processing"),
        (jobId) => {
          setPendingJobId(jobId);
          setDismissedJobId(null);
        },
      );
      return data;
    },
    onSuccess: (data) => {
      // Keep the job id whether pending or already finished, so a reload
      // re-polls getJob and the download button / text result survives.
      if (data.jobId) setPendingJobId(data.jobId);
      if (data.ok && data.pending) {
        setPhase("processing");
        setError("");
      } else if (data.ok) {
        setResult(data);
        setPhase("done");
        setError("");
      } else {
        setPhase("error");
        setError(data.error ?? "處理失敗");
      }
    },
    onError: (mutationError) => {
      setPhase("error");
      setError(mutationError instanceof Error ? mutationError.message : "處理失敗，請再試一次");
    },
  });

  const previewMutation = useMutation({
    mutationFn: async (file: File) =>
      uploadAndRun("preview", [file], {}, () => {}, undefined, (jobId) =>
        setPreviewJobId(jobId),
      ),
    onSuccess: (data) => {
      if (data.jobId) setPreviewJobId(data.jobId);
      if (data.ok && data.pending) {
        // Polling via previewJob; previewState stays "loading".
      } else if (data.ok && data.resultText) {
        try {
          const parsed = JSON.parse(data.resultText) as {
            pages?: { index: number; thumb: string }[];
            error?: string;
          };
          if (parsed.error) throw new Error(parsed.error);
          if (data.jobId) appliedPreviewRef.current = data.jobId;
          setOrganizePages(
            (parsed.pages ?? []).map((p) => ({
              index: p.index, rotation: 0, deleted: false, thumb: p.thumb,
            })),
          );
          setPreviewState("ready");
        } catch (e) {
          setPreviewState("error");
          setError(e instanceof Error ? e.message : "預覽失敗");
          setPreviewJobId(null);
        }
      } else {
        setPreviewState("error");
        setError(data.error ?? "預覽失敗");
        setPreviewJobId(null);
      }
    },
    onError: (mutationError) => {
      setPreviewState("error");
      setError(mutationError instanceof Error ? mutationError.message : "預覽失敗");
      setPreviewJobId(null);
    },
  });

  function pickFiles(picked: File[]) {
    if (picked.length === 0) return;
    interactedRef.current = true;
    const chosen = opDef.multiple ? picked : picked.slice(0, 1);
    const total = chosen.reduce((sum, f) => sum + f.size, 0);
    resetResult();
    if (total > MAX_UPLOAD_BYTES) {
      setError(`檔案總大小 ${formatSize(total)}，超過上限 128MB`);
      setFiles([]);
      setFileNames([]);
      return;
    }
    setFileNames(chosen.map((f) => f.name));
    if (op === "organize") {
      const file = chosen[0]!;
      deleteJobQuietly(previewJobId);
      setFiles(chosen);
      setOrganizePages([]);
      setSavedAdjustments([]);
      setPreviewJobId(null);
      appliedPreviewRef.current = null;
      setPreviewState("loading");
      previewMutation.mutate(file);
      return;
    }
    setFiles(chosen);
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    pickFiles(Array.from(event.target.files ?? []));
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    setDragover(false);
    pickFiles(Array.from(event.dataTransfer.files ?? []));
  }

  function buildParams(): Record<string, unknown> | null {
    switch (op) {
      case "split": {
        if (splitMode === "extract") {
          if (!/^[\d\s,\-]+$/.test(splitRanges.trim()) || !/\d/.test(splitRanges)) {
            setError("請輸入頁碼範圍，例如 1-3, 5, 8-10");
            return null;
          }
          return { mode: "extract", ranges: splitRanges.trim() };
        }
        return { mode: "each" };
      }
      case "organize": {
        const live = organizePages.filter((p) => !p.deleted);
        if (live.length === 0) {
          setError("至少要保留一頁");
          return null;
        }
        return {
          order: live.map((p) => p.index),
          rotations: Object.fromEntries(live.map((p) => [p.index, p.rotation])),
        };
      }
      case "pdf_to_images":
        return { format: imgFormat, dpi: Number(imgDpi) };
      case "compress":
        return { level: compressLevel };
      case "protect":
      case "unlock":
        if (!password) {
          setError(op === "protect" ? "請設定密碼" : "請輸入密碼");
          return null;
        }
        return { password };
      default:
        return {};
    }
  }

  function handleRun() {
    interactedRef.current = true;
    if (files.length === 0) {
      setError("請先選擇檔案");
      return;
    }
    if (op === "merge" && files.length < 2) {
      setError("合併至少需要兩個 PDF");
      return;
    }
    if (op === "organize" && previewState !== "ready") {
      setError("等縮圖預覽載入完成再送出");
      return;
    }
    const params = buildParams();
    if (!params) return;
    // Re-running abandons the previous result; submitting an organize
    // job also makes the thumbnail preview job disposable. Delete both
    // server-side copies now (thumbnails stay on screen from memory).
    deleteJobQuietly(pendingJobId ?? result?.jobId ?? null);
    if (op === "organize" && previewJobId) {
      deleteJobQuietly(previewJobId);
      setPreviewJobId(null);
    }
    setError("");
    setResult(null);
    setPendingJobId(null);
    setTempDeleted(false);
    setSaveFetchFailed(false);
    setUploadPct(0);
    setPhase("uploading");
    runMutation.mutate({ runOp: op, runFiles: files, params });
  }

  function movePage(from: number, to: number) {
    setOrganizePages((pages) => {
      const next = [...pages];
      const [moved] = next.splice(from, 1);
      if (moved) next.splice(to, 0, moved);
      return next;
    });
  }

  function updatePage(index: number, patch: Partial<OrganizePage>) {
    setOrganizePages((pages) =>
      pages.map((p, i) => (i === index ? { ...p, ...patch } : p)),
    );
  }

  function anchorDownload(target: File) {
    const objectUrl = URL.createObjectURL(target);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = target.name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }

  async function handleSave() {
    let file = preparedFile;
    if (!file) {
      // Large outputs are not prefetched into memory; fetch on tap so
      // the bytes are fully in hand before the server copy is deleted.
      if (!downloadUrl) return;
      setPrepareState("loading");
      try {
        const res = await fetch(downloadUrl);
        if (!res.ok) throw new Error("fetch failed");
        const blob = await res.blob();
        file = new File([blob], downloadFilename ?? "result", {
          type: blob.type || "application/octet-stream",
        });
        setPreparedFile(file);
        setPrepareState("ready");
      } catch {
        setPrepareState("failed");
        setSaveFetchFailed(true);
        setError("檔案準備失敗，請用下方直接下載");
        return;
      }
    }
    const touch = window.matchMedia("(pointer: coarse)").matches;
    if (touch && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: file.name });
      } catch (shareError) {
        // User cancelled the share sheet: nothing was taken, keep the
        // server copy so they can save again.
        if (shareError instanceof Error && shareError.name === "AbortError") return;
        anchorDownload(file);
      }
    } else {
      anchorDownload(file);
    }
    // Saved: delete the server-side temporary copy immediately.
    void claimDelete();
  }

  async function handleCopy() {
    if (!resultText) return;
    try {
      await navigator.clipboard.writeText(resultText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
      // Text taken: delete the server-side temporary copy — unless a
      // result file exists that is not in browser memory yet (large
      // output not prefetched, or prefetch failed). Deleting then
      // would break the save button; the save path deletes instead,
      // and the 15-minute sweep covers never saving.
      if (!downloadUrl || preparedFile) void claimDelete();
    } catch {
      setError("複製失敗，請長按文字手動複製");
    }
  }

  const healthText = health.isPending
    ? "健康檢查中…"
    : health.error
      ? "健康檢查失敗"
      : health.data.libreoffice
        ? `服務正常・${health.data.libreofficeVersion ?? "LibreOffice"}・中文字型${health.data.notoCjk ? " Noto CJK 已安裝" : "未安裝"}`
        : "服務正常・Office 轉 PDF 未安裝（其餘功能可用）";

  const showProgress = phase === "uploading" || phase === "processing";
  const progressPct =
    phase === "uploading"
      ? uploadPct
      : completed
        ? 100
        : jobData
          ? Math.max(2, jobData.progress)
          : null;
  const progressText =
    phase === "uploading"
      ? uploadPct >= 100
        ? "處理中，請稍候…"
        : `上傳中 ${uploadPct}%`
      : jobData
        ? `${jobData.message}（已等待 ${elapsed} 秒）`
        : `處理中，已等待 ${elapsed} 秒（大檔案需要較久，請勿關閉頁面）`;

  const fieldClass =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-base text-[var(--text)] outline-none focus:border-[var(--accent)] disabled:opacity-50";
  const labelClass = "mb-1 block text-sm font-bold text-[var(--text)]";

  return (
    <div className="min-h-screen bg-[var(--bg)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto max-w-[640px] px-3 pt-4 pb-28">
        <p className="text-center text-sm text-[var(--dim)]">
          儲存完成後立刻刪除暫存，不留備份；沒儲存的檔案 15 分鐘後也會自動刪除。不用交給可能偷偷備份的第三方網站。
        </p>
        <p className="mt-1 text-center text-xs text-[var(--faint)]" role="status">
          {healthText}
        </p>

        {/* 分類分頁 */}
        <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="功能分類">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === tabId}
              onClick={() => selectTab(t.id)}
              className={`min-w-[104px] flex-1 rounded-xl border px-2 py-3 text-base font-bold ${
                t.id === tabId
                  ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                  : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <section className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          {/* 功能卡片 */}
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="選擇功能">
            {tab.ops.map((def) => (
              <button
                key={def.op}
                type="button"
                role="radio"
                aria-checked={def.op === op}
                aria-label={def.label}
                onClick={() => selectOp(def.op)}
                className={`rounded-[10px] border px-2 py-3 text-center ${
                  def.op === op
                    ? "border-[var(--accent)] bg-[var(--accent-tint)]"
                    : "border-[var(--border)] bg-[var(--surface)]"
                }`}
              >
                <span className="block text-base font-extrabold text-[var(--text)]">{def.label}</span>
                <span className="mt-0.5 block text-[11px] font-bold tracking-wide text-[var(--accent)] uppercase">
                  {def.op}
                </span>
              </button>
            ))}
          </div>
          <p className="mt-3 text-sm text-[var(--dim)]">{opDef.hint}</p>

          {/* 功能選項 */}
          {op === "split" && (
            <div className="mt-3 grid gap-3">
              <div>
                <label className={labelClass} htmlFor="split-mode">模式</label>
                <select
                  id="split-mode"
                  aria-label="拆分模式"
                  className={fieldClass}
                  value={splitMode}
                  onChange={(e) => { interactedRef.current = true; setSplitMode(e.target.value as SplitMode); }}
                >
                  <option value="extract">提取指定頁碼</option>
                  <option value="each">每頁拆成獨立 PDF（zip）</option>
                </select>
              </div>
              {splitMode === "extract" && (
                <div>
                  <label className={labelClass} htmlFor="split-ranges">頁碼範圍</label>
                  <input
                    id="split-ranges"
                    aria-label="頁碼範圍"
                    className={fieldClass}
                    type="text"
                    inputMode="text"
                    placeholder="1-3, 5, 8-10"
                    value={splitRanges}
                    onChange={(e) => { interactedRef.current = true; setSplitRanges(e.target.value); }}
                  />
                </div>
              )}
            </div>
          )}
          {op === "pdf_to_images" && (
            <div className="mt-3 grid grid-cols-2 gap-3">
              <div>
                <label className={labelClass} htmlFor="img-format">圖片格式</label>
                <select
                  id="img-format"
                  aria-label="圖片格式"
                  className={fieldClass}
                  value={imgFormat}
                  onChange={(e) => { interactedRef.current = true; setImgFormat(e.target.value as ImgFormat); }}
                >
                  <option value="png">PNG</option>
                  <option value="jpg">JPG</option>
                </select>
              </div>
              <div>
                <label className={labelClass} htmlFor="img-dpi">解析度 DPI</label>
                <select
                  id="img-dpi"
                  aria-label="解析度 DPI"
                  className={fieldClass}
                  value={imgDpi}
                  onChange={(e) => { interactedRef.current = true; setImgDpi(e.target.value as ImgDpi); }}
                >
                  <option value="150">150（一般）</option>
                  <option value="300">300（高畫質）</option>
                </select>
              </div>
            </div>
          )}
          {op === "compress" && (
            <div className="mt-3">
              <label className={labelClass} htmlFor="compress-level">壓縮等級</label>
              <select
                id="compress-level"
                aria-label="壓縮等級"
                className={fieldClass}
                value={compressLevel}
                onChange={(e) => { interactedRef.current = true; setCompressLevel(e.target.value as CompressLevel); }}
              >
                <option value="light">輕度（高畫質 150 DPI）</option>
                <option value="medium">中度（推薦 110 DPI）</option>
                <option value="extreme">極限（72 DPI，適合傳 LINE）</option>
              </select>
            </div>
          )}
          {(op === "protect" || op === "unlock") && (
            <div className="mt-3">
              <label className={labelClass} htmlFor="pdf-password">
                {op === "protect" ? "設定開啟密碼" : "輸入 PDF 密碼"}
              </label>
              <input
                id="pdf-password"
                aria-label={op === "protect" ? "設定開啟密碼" : "輸入 PDF 密碼"}
                className={fieldClass}
                type="password"
                autoComplete="off"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          )}

          {/* 頁面重排縮圖 */}
          {op === "organize" && previewState === "loading" && (
            <p className="mt-3 text-sm text-[var(--dim)]" role="status">正在產生頁面縮圖…</p>
          )}
          {op === "organize" && previewState === "ready" && (
            <div className="mt-3">
              <p className="text-sm text-[var(--dim)]">
                共 {organizePages.length} 頁，保留 {organizePages.filter((p) => !p.deleted).length} 頁
              </p>
              <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-2">
                {organizePages.map((page, i) => (
                  <div
                    key={`${page.index}-${i}`}
                    className={`rounded-lg border border-[var(--border)] p-1.5 text-center ${page.deleted ? "opacity-50" : ""}`}
                  >
                    <img
                      src={page.thumb}
                      alt={`第 ${page.index + 1} 頁縮圖`}
                      className="mx-auto block h-[110px] w-[82px] rounded bg-[var(--surface-alt)] object-contain transition-transform"
                      style={{
                        transform: `rotate(${page.rotation}deg)`,
                        filter: page.deleted ? "grayscale(1) brightness(0.6)" : undefined,
                      }}
                    />
                    <div className="mt-1 text-xs text-[var(--dim)]">第 {page.index + 1} 頁</div>
                    <div className="mt-1 flex flex-wrap justify-center gap-1">
                      <button type="button" aria-label={`第 ${page.index + 1} 頁左轉 90 度`} className="rounded-md border border-[var(--border)] px-2 py-1 text-xs" onClick={() => updatePage(i, { rotation: (page.rotation + 270) % 360 })}>左轉</button>
                      <button type="button" aria-label={`第 ${page.index + 1} 頁右轉 90 度`} className="rounded-md border border-[var(--border)] px-2 py-1 text-xs" onClick={() => updatePage(i, { rotation: (page.rotation + 90) % 360 })}>右轉</button>
                      <button type="button" aria-label={`${page.deleted ? "復原" : "刪除"}第 ${page.index + 1} 頁`} className="rounded-md border border-[var(--border)] px-2 py-1 text-xs" onClick={() => updatePage(i, { deleted: !page.deleted })}>{page.deleted ? "復原" : "刪除"}</button>
                      <button type="button" aria-label={`第 ${page.index + 1} 頁上移`} className="rounded-md border border-[var(--border)] px-2 py-1 text-xs disabled:opacity-40" disabled={i === 0} onClick={() => movePage(i, i - 1)}>上移</button>
                      <button type="button" aria-label={`第 ${page.index + 1} 頁下移`} className="rounded-md border border-[var(--border)] px-2 py-1 text-xs disabled:opacity-40" disabled={i === organizePages.length - 1} onClick={() => movePage(i, i + 1)}>下移</button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 上傳區 */}
          <button
            type="button"
            aria-label={opDef.multiple ? "選擇要處理的檔案（可多選）" : "選擇要處理的檔案"}
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(event) => {
              event.preventDefault();
              setDragover(true);
            }}
            onDragLeave={() => setDragover(false)}
            onDrop={handleDrop}
            className={`mt-4 w-full rounded-[10px] border-2 border-dashed px-3 py-5 text-center ${
              dragover
                ? "border-[var(--accent)] bg-[var(--accent-tint)]"
                : "border-[var(--accent)] bg-[var(--surface-alt)]"
            }`}
          >
            <span className="block text-base font-bold text-[var(--text)]">
              {files.length > 0
                ? `已選 ${files.length} 個檔案（點此重新選擇）`
                : opDef.multiple
                  ? "點選上傳檔案（可多選）"
                  : "點選上傳檔案"}
            </span>
            {files.length > 0 && (
              <span className="mt-1 block text-sm break-all text-[var(--dim)]">
                {files.map((f) => `${f.name}（${formatSize(f.size)}）`).join("、")}
              </span>
            )}
            {files.length === 0 && fileNames.length > 0 && (pendingJobId !== null || previewJobId !== null) && (
              <span className="mt-1 block text-sm break-all text-[var(--dim)]">
                上次檔案：{fileNames.join("、")}（重新處理請重新選擇）
              </span>
            )}
            <span className="mt-1 block text-xs text-[var(--faint)]">總上限 128MB</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            aria-label="檔案選擇"
            className="hidden"
            accept={opDef.accept}
            multiple={opDef.multiple}
            onChange={handleFileChange}
          />

          <button
            type="button"
            onClick={handleRun}
            disabled={busy}
            className="mt-4 w-full rounded-[10px] bg-[var(--accent)] px-4 py-3.5 text-lg font-extrabold text-[var(--on-accent)] disabled:bg-[var(--disabled)]"
          >
            {busy ? "處理中…" : op === "organize" ? "確認頁面順序並處理" : "開始處理"}
          </button>

          {showProgress && (
            <div className="mt-3">
              <div className="h-2 overflow-hidden rounded bg-[var(--border)]">
                <div
                  className="h-full bg-[var(--accent)] transition-[width] duration-300"
                  style={{ width: `${progressPct ?? 2}%` }}
                />
              </div>
              <p className="mt-1 text-sm text-[var(--dim)]" role="status">{progressText}</p>
            </div>
          )}

          {error && (
            <p className="mt-3 text-sm font-bold text-[var(--error)]" role="alert">{error}</p>
          )}

          {completed && (
            <div className="mt-4 rounded-[10px] border border-[var(--border)] bg-[var(--surface-alt)] p-3">
              <p className="text-sm font-bold text-[var(--success)]" role="status">{doneMessage}</p>
              {resultText && (
                <>
                  <textarea
                    aria-label="提取出的文字"
                    className="mt-2 h-36 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2.5 font-mono text-sm text-[var(--text)]"
                    readOnly
                    value={resultText}
                  />
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="mt-2 w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 font-extrabold text-[var(--on-accent)]"
                  >
                    {copied ? "已複製" : "一鍵複製文字"}
                  </button>
                  {tempDeleted && !downloadUrl && (
                    <p className="mt-2 text-center text-xs text-[var(--faint)]" role="status">
                      已複製，伺服器暫存已立刻刪除
                    </p>
                  )}
                </>
              )}
              {downloadUrl && downloadFilename && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleSave()}
                    disabled={prepareState === "loading"}
                    className="mt-2 w-full rounded-[10px] bg-[var(--accent)] px-4 py-4 text-lg font-extrabold text-[var(--on-accent)] disabled:bg-[var(--disabled)]"
                  >
                    {prepareState === "loading"
                      ? "準備檔案中…"
                      : `儲存檔案：${downloadFilename}${downloadSize ? `（${formatSize(downloadSize)}）` : ""}`}
                  </button>
                  {saveFetchFailed && !tempDeleted && (
                    <a
                      href={downloadUrl}
                      download={downloadFilename}
                      onClick={() => {
                        // Direct browser download: give it a head start
                        // before deleting the server copy, so the
                        // in-flight download is not cut off.
                        setTimeout(() => void claimDelete(), 20_000);
                      }}
                      className="mt-2 block text-center text-sm font-bold text-[var(--accent)] underline"
                    >
                      直接下載 {downloadFilename}
                    </a>
                  )}
                  <p className="mt-2 text-center text-xs text-[var(--faint)]" role="status">
                    {tempDeleted
                      ? "已儲存，伺服器暫存已立刻刪除；重載頁面後無法再下載"
                      : "儲存後立刻刪除伺服器暫存；沒儲存也會在 15 分鐘後自動刪除"}
                  </p>
                </>
              )}
            </div>
          )}

          {/* 清除任務狀態：恢復的任務卡住、失敗或不想等時，回到乾淨表單重試 */}
          {(pendingJobId !== null || result !== null) && (
            <button
              type="button"
              onClick={clearJobState}
              className="mt-4 block w-full p-2 text-center text-sm text-[var(--dim)] underline"
            >
              清除此任務狀態，重新開始
            </button>
          )}
          {op === "organize" && previewJobId !== null && pendingJobId === null && (
            <button
              type="button"
              onClick={clearPreview}
              className="mt-2 block w-full p-2 text-center text-sm text-[var(--dim)] underline"
            >
              清除頁面預覽，重新選擇檔案
            </button>
          )}
        </section>
      </main>
    </div>
  );
}
