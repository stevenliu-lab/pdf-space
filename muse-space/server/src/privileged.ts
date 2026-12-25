// Native host work for the PDF 萬用工具箱: running the pdf-space
// (https://github.com/stevenliu-lab/pdf-space) Python operations on
// uploaded files. Actions reach these handlers only through
// ctx.executePrivileged with the contracts below.
//
// Each privileged invocation runs in a fresh sandbox filesystem, so the
// whole job finishes inside one call: inputs arrive as base64, the
// finished file returns as base64, and the action stores it in
// ctx.blobs. Jobs too large for that round trip take the agent path in
// actions.ts instead (which imports OPS from ~/workspace/pdf-space/
// server.py on the host).
//
// PYTHON_OPS below is server.py from the repo, verbatim up to the HTTP
// handler (env config, JobStore, pip auto-install helpers, preview, all
// 14 ops, OPS registry), minus the standalone cleanup thread, plus a
// small CLI entry that reads a manifest and writes result.json. Keep it
// in sync with the repo when server.py changes. System packages it
// needs (pypdf, pypdfium2, Pillow, pikepdf, pillow-heif,
// rapidocr-onnxruntime, pdf2docx, pdfplumber, openpyxl) and LibreOffice
// + fonts-noto-cjk are installed on the host; runHealth verifies them.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";

const PYTHON = "/usr/bin/python3";
const JOB_TIMEOUT_SECS = 1800;
// The daemon truncates very large privileged responses (verified on the
// yt-dlp space: ~25MB failed, 9.3MB succeeded), so bigger outputs report
// tooLarge and the action hands the job to the background agent instead.
const MAX_RETURN_BYTES = 10_000_000;

export const PDF_OPS = [
  "merge", "split", "organize",
  "images_to_pdf", "pdf_to_images",
  "compress", "repair", "protect", "unlock",
  "extract_text", "ocr", "metadata_clean",
  "office_to_pdf", "pdf_to_word", "pdf_to_excel",
  "preview",
] as const;

// NOTE: contract schemas must be fully self-contained literals — the build
// extracts this block into a generated file without surrounding helpers.
export const privileged = definePrivilegedContracts({
  runPdf: {
    request: z.object({
      op: z.enum([
        "merge", "split", "organize",
        "images_to_pdf", "pdf_to_images",
        "compress", "repair", "protect", "unlock",
        "extract_text", "ocr", "metadata_clean",
        "office_to_pdf", "pdf_to_word", "pdf_to_excel",
        "preview",
      ]),
      paramsJson: z.string().max(100_000),
      files: z.array(
        z.object({
          name: z.string().min(1).max(300),
          base64: z.string().min(1),
        }),
      ).min(1).max(50),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      message: z.string(),
      filename: z.string().nullable(),
      fileSize: z.number().nullable(),
      base64: z.string().nullable(),
      resultText: z.string().nullable(),
      tooLarge: z.boolean(),
    }),
    timeoutMs: 1_800_000,
  },
  runHealth: {
    request: z.object({}),
    response: z.object({
      libreoffice: z.boolean(),
      libreofficeVersion: z.string().nullable(),
      notoCjk: z.boolean(),
      pythonVersion: z.string().nullable(),
      packages: z.record(z.string(), z.boolean()),
    }),
    timeoutMs: 60_000,
  },
});

const PYTHON_OPS = String.raw`import os
import sys
import json
import re
import uuid
import time
import shutil
import zipfile
import threading
import tempfile
import subprocess
import importlib.util
import base64
import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, quote

# ---------------- env config ----------------
HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8767"))
LIBREOFFICE_PATH = os.environ.get("LIBREOFFICE_PATH") or shutil.which("libreoffice") or shutil.which("soffice")
UPLOAD_LIMIT = 128 * 1024 * 1024
JOB_TTL = 15 * 60
ERR_LIMIT = "上傳檔案總大小超過 128MB，請減少檔案數量或大小後再試"
ERR_NO_LIBREOFFICE = "目前環境未安裝 LibreOffice，暫不支援 Office 轉 PDF，其餘功能皆可正常使用"

JOBS = {}
JOBS_LOCK = threading.Lock()


def _now():
    return time.time()


class JobStore:
    def __init__(self):
        self.jobs = {}
        self.lock = threading.Lock()

    def create(self):
        job_id = uuid.uuid4().hex
        d = tempfile.mkdtemp(prefix="pdfjob_")
        with self.lock:
            self.jobs[job_id] = {
                "id": job_id, "dir": d, "status": "queued", "progress": 0,
                "message": "已加入佇列", "filename": None, "result_text": None,
                "error": None, "created": _now(), "updated": _now(),
            }
        return job_id, d

    def get(self, job_id):
        with self.lock:
            j = self.jobs.get(job_id)
            return dict(j) if j else {}

    def update(self, job_id, **fields):
        with self.lock:
            if job_id in self.jobs:
                self.jobs[job_id].update(fields)
                self.jobs[job_id]["updated"] = _now()

    def set_progress(self, job_id, progress, message):
        with self.lock:
            if job_id in self.jobs:
                self.jobs[job_id]["progress"] = max(0, min(100, int(progress)))
                self.jobs[job_id]["message"] = message
                self.jobs[job_id]["updated"] = _now()

    def done(self, job_id, filename, result_text=None, message="處理完成"):
        with self.lock:
            if job_id in self.jobs:
                self.jobs[job_id].update(status="done", progress=100, message=message,
                                         filename=filename, result_text=result_text, updated=_now())

    def error(self, job_id, message):
        with self.lock:
            if job_id in self.jobs:
                self.jobs[job_id].update(status="error", message=message, updated=_now())

    def snapshot(self):
        with self.lock:
            return list(self.jobs.values())

    def pop_dir(self, job_id):
        with self.lock:
            j = self.jobs.pop(job_id, None)
            return j["dir"] if j else None


store = JobStore()


def _cleanup_loop():
    while True:
        time.sleep(30)
        now = _now()
        dead = [j["id"] for j in store.snapshot() if now - j["updated"] > JOB_TTL]
        for jid in dead:
            d = store.pop_dir(jid)
            if d and os.path.isdir(d):
                shutil.rmtree(d, ignore_errors=True)



# ---------------- pip auto-install helpers ----------------
CORE_PKGS = [("pypdf", "pypdf"), ("pypdfium2", "pypdfium2"), ("PIL", "Pillow"), ("pikepdf", "pikepdf")]
ON_DEMAND = {
    "heic": [("pillow_heif", "pillow-heif")],
    "ocr": [("rapidocr_onnxruntime", "rapidocr-onnxruntime")],
    "word": [("pdf2docx", "pdf2docx")],
    "excel": [("pdfplumber", "pdfplumber"), ("openpyxl", "openpyxl")],
}


def _pip_install(pkgs):
    for mod, name in pkgs:
        if importlib.util.find_spec(mod) is not None:
            continue
        try:
            subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--break-system-packages", name], check=False, timeout=300)
            if importlib.util.find_spec(mod) is None:
                # 系統套件衝突（如 Debian numpy 無 RECORD）時強制重裝
                subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--break-system-packages", "--ignore-installed", name], check=False, timeout=600)
        except Exception as e:
            print("pip install failed", name, e, flush=True)


def ensure_core():
    _pip_install(CORE_PKGS)


def ensure_packages(kind):
    pkgs = ON_DEMAND.get(kind, [])
    if not pkgs:
        return
    _pip_install(pkgs)


# ---------------- multipart parser (stdlib only) ----------------
def parse_multipart(headers, rfile):
    ctype = headers.get("Content-Type", "")
    if not ctype.startswith("multipart/form-data"):
        return {}, []
    m = re.search(r'boundary="?([^";]+)"?', ctype)
    if not m:
        return {}, []
    boundary = b"--" + m.group(1).encode()
    data = rfile.read(int(headers.get("Content-Length", 0) or 0))
    if len(data) > UPLOAD_LIMIT:
        raise ValueError(ERR_LIMIT)
    fields = {}
    files = []
    for part in data.split(boundary):
        if part.strip() in (b"", b"--"):
            continue
        if part.startswith(b"\r\n"):
            part = part[2:]
        if part.endswith(b"\r\n"):
            part = part[:-2]
        if b"\r\n\r\n" not in part:
            continue
        head, body = part.split(b"\r\n\r\n", 1)
        name = None
        fname = None
        for line in head.decode("utf-8", "replace").split("\r\n"):
            if not line.lower().startswith("content-disposition:"):
                continue
            for tok in line.split(":", 1)[1].split(";"):
                tok = tok.strip()
                if tok.lower().startswith("name="):
                    name = tok[5:].strip().strip('"')
                elif tok.lower().startswith("filename="):
                    fname = tok[9:].strip().strip('"')
        if fname is not None:
            files.append({"field": name, "filename": fname, "data": body})
        elif name is not None:
            fields.setdefault(name, []).append(body.decode("utf-8", "replace"))
    return fields, files


# ---------------- helpers ----------------
def sanitize_filename(name):
    base = os.path.basename(str(name).replace("\\", "/"))
    base = re.sub(r'[^A-Za-z0-9._\-]', "_", base)
    return base or "file"


def update_progress(job_id, current, total, label="頁"):
    pct = int(current / total * 100) if total else 0
    store.set_progress(job_id, pct, f"正在處理第 {current}/{total} {label}...")


def save_upload(job_id, upfile):
    jobdir = store.get(job_id).get("dir")
    path = os.path.join(jobdir, sanitize_filename(upfile["filename"]))
    with open(path, "wb") as fh:
        fh.write(upfile["data"])
    return path


# ---------------- preview ----------------
def do_preview(file_paths):
    try:
        import pypdfium2 as pdfium
        from PIL import Image
    except Exception:
        return {"count": 0, "pages": [], "error": "無法載入 pypdfium2/Pillow"}
    pages = []
    if not file_paths:
        return {"count": 0, "pages": []}
    try:
        doc = pdfium.PdfDocument(file_paths[0])
    except Exception:
        return {"count": 0, "pages": [], "error": "無法開啟 PDF"}
    for i in range(len(doc)):
        try:
            bitmap = doc[i].render(scale=0.4)
            pil_img = bitmap.to_pil()
            buf = io.BytesIO()
            pil_img.convert("RGB").save(buf, format="JPEG", quality=70)
            pages.append({"index": i, "thumb": "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")})
        except Exception:
            continue
    doc.close()
    return {"count": len(pages), "pages": pages}


# ---------------- ops: merge / split / organize ----------------
def op_merge(job_id, files, params):
    from pypdf import PdfReader, PdfWriter
    jobdir = store.get(job_id)["dir"]
    writer = PdfWriter()
    saved = []
    total = len(files)
    for i, f in enumerate(files):
        path = os.path.join(jobdir, f"{i}_{sanitize_filename(f['filename'])}")
        with open(path, "wb") as fh:
            fh.write(f["data"])
        saved.append(path)
    for i, path in enumerate(saved):
        writer.append(PdfReader(path))
        update_progress(job_id, i + 1, total, "個檔案")
    out = os.path.join(jobdir, "merged.pdf")
    with open(out, "wb") as fh:
        writer.write(fh)
    store.done(job_id, out, message=f"合併 {total} 個檔案完成")


def op_split(job_id, files, params):
    from pypdf import PdfReader, PdfWriter
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    reader = PdfReader(path)
    mode = params.get("mode", "extract")
    total = len(reader.pages)
    if mode == "each":
        zpath = os.path.join(jobdir, "pages.zip")
        with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as zf:
            for i in range(total):
                writer = PdfWriter()
                writer.add_page(reader.pages[i])
                buf = io.BytesIO()
                writer.write(buf)
                zf.writestr(f"第{i+1}頁.pdf", buf.getvalue())
                update_progress(job_id, i + 1, total, "頁")
        store.done(job_id, zpath, message=f"拆分成 {total} 個單頁 PDF")
    else:
        ranges = params.get("ranges", "")
        indexes = []
        for token in ranges.split(","):
            token = token.strip()
            if not token:
                continue
            if "-" in token:
                a, b = token.split("-", 1)
                indexes.extend(range(int(a) - 1, int(b)))
            else:
                indexes.append(int(token) - 1)
        indexes = [i for i in indexes if 0 <= i < total]
        writer = PdfWriter()
        for n, i in enumerate(indexes):
            writer.add_page(reader.pages[i])
            update_progress(job_id, n + 1, len(indexes), "頁")
        out = os.path.join(jobdir, "extracted.pdf")
        with open(out, "wb") as fh:
            writer.write(fh)
        store.done(job_id, out, message=f"擷取 {len(indexes)} 頁完成")


def op_organize(job_id, files, params):
    from pypdf import PdfReader, PdfWriter
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    reader = PdfReader(path)
    order = params.get("order") or list(range(len(reader.pages)))
    rotations = params.get("rotations") or {}
    writer = PdfWriter()
    total = len(order)
    for n, idx in enumerate(order):
        page = reader.pages[int(idx)]
        rot = int(rotations.get(str(idx), rotations.get(idx, 0)))
        if rot:
            page = page.rotate(rot)
        writer.add_page(page)
        update_progress(job_id, n + 1, total, "頁")
    out = os.path.join(jobdir, "organized.pdf")
    with open(out, "wb") as fh:
        writer.write(fh)
    store.done(job_id, out, message="重新排序/旋轉完成")


# ---------------- ops: images_to_pdf / pdf_to_images ----------------
def op_images_to_pdf(job_id, files, params):
    from PIL import Image, ImageOps
    if any(f["filename"].lower().endswith((".heic", ".heif")) for f in files):
        store.set_progress(job_id, 0, "正在自動安裝 HEIC 元件...")
        ensure_packages("heic")
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
    except Exception:
        pass
    jobdir = store.get(job_id)["dir"]
    a4_w, a4_h = 1240, 1754
    imgs = []
    total = len(files)
    for i, f in enumerate(files):
        try:
            im = Image.open(io.BytesIO(f["data"]))
            try:
                im = ImageOps.exif_transpose(im)
            except Exception:
                pass
            im = im.convert("RGB")
            im.thumbnail((a4_w, a4_h))
            canvas = Image.new("RGB", (a4_w, a4_h), "white")
            canvas.paste(im, ((a4_w - im.width) // 2, (a4_h - im.height) // 2))
            imgs.append(canvas)
        except Exception:
            continue
        update_progress(job_id, i + 1, total, "張圖片")
    if not imgs:
        store.error(job_id, "沒有可處理的圖片")
        return
    out = os.path.join(jobdir, "images.pdf")
    imgs[0].save(out, save_all=True, append_images=imgs[1:])
    store.done(job_id, out, message=f"轉出 {len(imgs)} 頁圖片 PDF")


def op_pdf_to_images(job_id, files, params):
    import pypdfium2 as pdfium
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    fmt = params.get("format", "png")
    dpi = int(params.get("dpi", 150))
    scale = dpi / 72
    ext = "png" if fmt == "png" else "jpg"
    doc = pdfium.PdfDocument(path)
    total = len(doc)
    zpath = os.path.join(jobdir, "images.zip")
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as zf:
        for i in range(total):
            try:
                pil = doc[i].render(scale=scale).to_pil()
                buf = io.BytesIO()
                if ext == "png":
                    pil.save(buf, format="PNG")
                else:
                    pil.convert("RGB").save(buf, format="JPEG", quality=85)
                zf.writestr(f"第{i+1}頁.{ext}", buf.getvalue())
            except Exception:
                continue
            update_progress(job_id, i + 1, total, "頁")
    doc.close()
    store.done(job_id, zpath, message=f"轉出 {total} 頁圖片")


# ---------------- ops: compress / repair / protect / unlock ----------------
def op_compress(job_id, files, params):
    import pikepdf
    from PIL import Image
    from pikepdf import PdfImage
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    level = params.get("level", "medium")
    dpi_target = {"light": 150, "medium": 110, "extreme": 72}.get(level, 110)
    quality = {"light": 80, "medium": 70, "extreme": 55}.get(level, 70)
    max_px = int(dpi_target * 8.27)
    original_size = os.path.getsize(path)
    out = os.path.join(jobdir, "compressed.pdf")
    try:
        with pikepdf.open(path, allow_overwriting_input=False) as pdf:
            pages = list(pdf.pages)
            total_pages = len(pages)
            for n, page in enumerate(pages):
                try:
                    xobjs = page.Resources.get("/XObject", {})
                except Exception:
                    continue
                if not xobjs:
                    continue
                for key in xobjs:
                    try:
                        xobj = xobjs[key]
                        try:
                            xobj = pdf.resolve(xobj)
                        except Exception:
                            pass
                        if xobj.get("/Subtype") != "/Image":
                            continue
                        pil_img = PdfImage(xobj).as_pil_image()
                        w, h = pil_img.size
                        if w <= max_px and h <= max_px:
                            continue
                        pil_img.thumbnail((max_px, max_px))
                        pil_img = pil_img.convert("RGB")
                        buf = io.BytesIO()
                        pil_img.save(buf, format="JPEG", quality=quality)
                        xobj.StreamData = buf.getvalue()
                        xobj.update({
                            "/Type": "/XObject",
                            "/Subtype": "/Image",
                            "/ColorSpace": "/DeviceRGB",
                            "/Width": pil_img.width,
                            "/Height": pil_img.height,
                            "/Filter": "/DCTDecode",
                        })
                    except Exception:
                        continue
                update_progress(job_id, n + 1, total_pages, "頁")
            pdf.save(out, compress_streams=True, object_stream_mode=pikepdf.ObjectStreamMode.generate)
    except Exception:
        shutil.copy2(path, out)
    new_size = os.path.getsize(out)
    note = ""
    if new_size > original_size:
        note = "（壓縮後檔案反而變大，已回傳處理結果）"
    store.done(job_id, out, message=f"壓縮完成（等級 {level}）{note}")


def op_repair(job_id, files, params):
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    out = os.path.join(jobdir, "repaired.pdf")
    try:
        import pikepdf
        with pikepdf.open(path, allow_overwriting_input=False) as pdf:
            pdf.save(out)
        store.done(job_id, out, message="PDF 修復完成")
        return
    except Exception:
        pass
    try:
        from pypdf import PdfReader, PdfWriter
        reader = PdfReader(path, strict=False)
        writer = PdfWriter()
        for page in reader.pages:
            writer.add_page(page)
        with open(out, "wb") as fh:
            writer.write(fh)
        store.done(job_id, out, message="PDF 修復完成（pypdf 重寫）")
    except Exception as e:
        store.error(job_id, f"無法修復 PDF：{e}")


def op_protect(job_id, files, params):
    import pikepdf
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    password = params.get("password", "")
    out = os.path.join(jobdir, "protected.pdf")
    try:
        with pikepdf.open(path) as pdf:
            pdf.save(out,
                     encryption=pikepdf.Encryption(owner=password, user=password,
                                                   R=6))
        store.done(job_id, out, message="PDF 加密保護完成")
    except Exception as e:
        store.error(job_id, f"加密失敗：{e}")


def op_unlock(job_id, files, params):
    import pikepdf
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    password = params.get("password", "")
    out = os.path.join(jobdir, "unlocked.pdf")
    try:
        with pikepdf.open(path, password=password) as pdf:
            pdf.save(out)
        store.done(job_id, out, message="解密完成")
    except Exception:
        store.error(job_id, "密碼不正確")


# ---------------- ops: extract_text / ocr / metadata_clean ----------------
def op_extract_text(job_id, files, params):
    from pypdf import PdfReader
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    reader = PdfReader(path)
    total = len(reader.pages)
    texts = []
    for i, page in enumerate(reader.pages):
        try:
            texts.append(page.extract_text() or "")
        except Exception:
            texts.append("")
        update_progress(job_id, i + 1, total, "頁")
    stem = os.path.splitext(sanitize_filename(f["filename"]))[0]
    out = os.path.join(jobdir, stem + ".txt")
    content = "\n".join(texts)
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(content)
    store.done(job_id, out, result_text=content, message="文字擷取完成")


def op_ocr(job_id, files, params):
    ensure_packages("ocr")
    import pypdfium2 as pdfium
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    doc = pdfium.PdfDocument(path)
    total = len(doc)
    lines = []
    try:
        from rapidocr_onnxruntime import RapidOCR
        ocr = RapidOCR()
    except Exception:
        doc.close()
        store.error(job_id, "RapidOCR 元件載入失敗，OCR 無法執行")
        return
    for i in range(total):
        try:
            pil = doc[i].render(scale=200 / 72).to_pil().convert("RGB")
            result, _ = ocr(pil)
            if result:
                for box, text, score in result:
                    lines.append(text)
        except Exception:
            pass
        update_progress(job_id, i + 1, total, "頁")
    doc.close()
    stem = os.path.splitext(sanitize_filename(f["filename"]))[0]
    out = os.path.join(jobdir, stem + "_ocr.txt")
    content = "\n".join(lines)
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(content)
    store.done(job_id, out, result_text=content, message="OCR 識別完成")


def op_metadata_clean(job_id, files, params):
    import pikepdf
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    stem = os.path.splitext(sanitize_filename(f["filename"]))[0]
    out = os.path.join(jobdir, stem + "_cleaned.pdf")
    try:
        with pikepdf.open(path, allow_overwriting_input=False) as pdf:
            try:
                pdf.docinfo.clear()
            except Exception:
                pass
            root = pdf.Root
            if "/Metadata" in root:
                del root["/Metadata"]
            pdf.save(out)
        store.done(job_id, out, message="中繼資料清除完成")
    except Exception as e:
        store.error(job_id, f"清除中繼資料失敗：{e}")


# ---------------- ops: office_to_pdf ----------------
def _which_libreoffice():
    return LIBREOFFICE_PATH or shutil.which("libreoffice") or shutil.which("soffice")


def _ensure_libreoffice(job_id):
    exe = _which_libreoffice()
    if exe:
        return exe
    if os.geteuid() == 0 and shutil.which("apt-get"):
        store.set_progress(job_id, 0, "正在自動安裝 LibreOffice 元件...")
        try:
            subprocess.run(["apt-get", "update"], check=False, timeout=600)
            subprocess.run(["apt-get", "install", "-y", "--no-install-recommends",
                            "libreoffice-writer", "libreoffice-calc", "libreoffice-impress",
                            "fonts-noto-cjk"], check=False, timeout=600)
        except Exception as e:
            print("apt install libreoffice failed", e, flush=True)
        exe = _which_libreoffice()
        if exe:
            return exe
    return None


def op_office_to_pdf(job_id, files, params):
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    stem = os.path.splitext(sanitize_filename(f["filename"]))[0]
    out = os.path.join(jobdir, stem + ".pdf")
    exe = _ensure_libreoffice(job_id)
    if not exe:
        store.error(job_id, ERR_NO_LIBREOFFICE)
        return
    profile = os.path.join(jobdir, "libreoffice_profile")
    try:
        subprocess.run(
            [exe, "--headless", "--convert-to", "pdf", "--outdir", jobdir,
             "-env:UserInstallation=file://" + profile, path],
            check=False, timeout=180,
        )
    except Exception as e:
        store.error(job_id, f"LibreOffice 轉換失敗：{e}")
        return
    if not os.path.exists(out):
        for name in os.listdir(jobdir):
            if name.lower().endswith(".pdf") and name != sanitize_filename(f["filename"]):
                out = os.path.join(jobdir, name)
                break
    if not os.path.exists(out):
        store.error(job_id, "LibreOffice 未產出 PDF 檔案")
        return
    store.done(job_id, out, message="Office 轉 PDF 完成")


# ---------------- ops: pdf_to_word / pdf_to_excel ----------------
def op_pdf_to_word(job_id, files, params):
    ensure_packages("word")
    from pdf2docx import Converter
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    stem = os.path.splitext(sanitize_filename(f["filename"]))[0]
    out = os.path.join(jobdir, stem + ".docx")
    try:
        cv = Converter(path)
        cv.convert(out)
        cv.close()
        store.done(job_id, out, message="PDF 轉 Word 完成")
    except Exception as e:
        store.error(job_id, f"PDF 轉 Word 失敗：{e}")


def op_pdf_to_excel(job_id, files, params):
    ensure_packages("excel")
    import pdfplumber
    import openpyxl
    f = files[0]
    jobdir = store.get(job_id)["dir"]
    path = save_upload(job_id, f)
    stem = os.path.splitext(sanitize_filename(f["filename"]))[0]
    out = os.path.join(jobdir, stem + ".xlsx")
    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    any_tables = False
    try:
        with pdfplumber.open(path) as pdf:
            total = len(pdf.pages)
            for i, page in enumerate(pdf.pages):
                try:
                    tables = page.extract_tables() or []
                except Exception:
                    tables = []
                ws = wb.create_sheet(title=f"第{i+1}頁")
                if tables:
                    any_tables = True
                    r = 0
                    for table in tables:
                        for row in table:
                            r += 1
                            for c, val in enumerate(row, 1):
                                ws.cell(row=r, column=c, value=val if val is not None else "")
                        r += 1
                else:
                    ws["A1"] = "本頁未偵測到表格"
                update_progress(job_id, i + 1, total, "頁")
    except Exception as e:
        store.error(job_id, f"PDF 轉 Excel 失敗：{e}")
        return
    wb.save(out)
    msg = "PDF 轉 Excel 完成（有表格）" if any_tables else "PDF 轉 Excel 完成（無表格，已建立空白工作表）"
    store.done(job_id, out, message=msg)


# ---------------- op registry ----------------
OPS = {
    "merge": op_merge,
    "split": op_split,
    "organize": op_organize,
    "images_to_pdf": op_images_to_pdf,
    "pdf_to_images": op_pdf_to_images,
    "compress": op_compress,
    "repair": op_repair,
    "protect": op_protect,
    "unlock": op_unlock,
    "extract_text": op_extract_text,
    "ocr": op_ocr,
    "metadata_clean": op_metadata_clean,
    "office_to_pdf": op_office_to_pdf,
    "pdf_to_word": op_pdf_to_word,
    "pdf_to_excel": op_pdf_to_excel,
}


def _run_job(job_id, op, files, params):
    try:
        store.update(job_id, status="running", message="處理中...")
        OPS[op](job_id, files, params)
    except Exception as e:
        store.error(job_id, f"處理失敗：{e}")


# ---------------- space CLI entry (added for the Muse space mount) ----
# Reads a manifest JSON: {"op": ..., "params": {...},
# "files": [{"filename": ..., "path": ...}]} and writes result.json next
# to the manifest: {"status": "done"|"error", "message": ...,
# "filename": <output path or null>, "result_text": ...}.
# For op == "preview", result_text is the JSON thumbnail list.
def _cli_main():
    manifest_path = sys.argv[1]
    with open(manifest_path, encoding="utf-8") as fh:
        manifest = json.load(fh)
    result_path = os.path.join(os.path.dirname(os.path.abspath(manifest_path)), "result.json")
    op = manifest["op"]
    params = manifest.get("params") or {}
    files = []
    for entry in manifest["files"]:
        with open(entry["path"], "rb") as fh:
            files.append({"filename": entry["filename"], "data": fh.read()})
    if op == "preview":
        paths = [entry["path"] for entry in manifest["files"]]
        preview = do_preview(paths)
        result = {
            "status": "error" if preview.get("error") else "done",
            "message": preview.get("error") or "預覽完成",
            "filename": None,
            "result_text": json.dumps(preview, ensure_ascii=False),
        }
    else:
        job_id, _jobdir = store.create()
        try:
            OPS[op](job_id, files, params)
        except Exception as e:
            store.error(job_id, "處理失敗：" + str(e))
        job = store.get(job_id)
        if job.get("status") == "done":
            result = {
                "status": "done",
                "message": job.get("message") or "處理完成",
                "filename": job.get("filename"),
                "result_text": job.get("result_text"),
            }
        else:
            result = {
                "status": "error",
                "message": job.get("message") or "處理失敗",
                "filename": None,
                "result_text": None,
            }
    with open(result_path, "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False)


if __name__ == "__main__":
    _cli_main()`;

interface CliResult {
  status: string;
  message: string;
  filename: string | null;
  result_text: string | null;
}

async function runCommand(
  args: string[],
  timeoutSecs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeoutSecs * 1000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function lastErrorLine(logTail: string): string {
  const lines = logTail.split("\n").map((l) => l.trim()).filter(Boolean);
  const errorLine = [...lines].reverse().find((l) =>
    /error|invalid|failed|no such|not found|traceback/i.test(l),
  );
  return errorLine ?? lines[lines.length - 1] ?? "未知錯誤";
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async runPdf({ op, paramsJson, files }) {
    const dir = `/tmp/pdf-toolbox-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    mkdirSync(dir, { recursive: true });
    try {
      const manifestFiles = files.map((file, index) => {
        const safeName = basename(file.name.replace(/\\/g, "/")) || `file-${index}`;
        const path = join(dir, `in_${index}_${safeName}`);
        writeFileSync(path, Buffer.from(file.base64, "base64"));
        return { filename: file.name, path };
      });
      let params: unknown = {};
      try {
        params = JSON.parse(paramsJson) as unknown;
      } catch {
        params = {};
      }
      const manifestPath = join(dir, "manifest.json");
      writeFileSync(manifestPath, JSON.stringify({ op, params, files: manifestFiles }));
      const runnerPath = join(dir, "runner.py");
      writeFileSync(runnerPath, PYTHON_OPS);
      const { exitCode, stderr } = await runCommand(
        [PYTHON, runnerPath, manifestPath],
        JOB_TIMEOUT_SECS,
      );
      const resultPath = join(dir, "result.json");
      if (!existsSync(resultPath)) {
        return {
          ok: false,
          error: `處理失敗：${lastErrorLine(stderr)}（exit ${exitCode}）`,
          message: "",
          filename: null,
          fileSize: null,
          base64: null,
          resultText: null,
          tooLarge: false,
        };
      }
      const result = JSON.parse(readFileSync(resultPath, "utf-8")) as CliResult;
      if (result.status !== "done") {
        return {
          ok: false,
          error: result.message || "處理失敗",
          message: result.message || "",
          filename: null,
          fileSize: null,
          base64: null,
          resultText: null,
          tooLarge: false,
        };
      }
      if (!result.filename) {
        // Preview and any text-only result: no output file.
        return {
          ok: true,
          error: null,
          message: result.message,
          filename: null,
          fileSize: null,
          base64: null,
          resultText: result.result_text,
          tooLarge: false,
        };
      }
      const fileSize = statSync(result.filename).size;
      if (fileSize > MAX_RETURN_BYTES) {
        return {
          ok: false,
          error: null,
          message: result.message,
          filename: basename(result.filename),
          fileSize,
          base64: null,
          resultText: result.result_text,
          tooLarge: true,
        };
      }
      return {
        ok: true,
        error: null,
        message: result.message,
        filename: basename(result.filename),
        fileSize,
        base64: readFileSync(result.filename).toString("base64"),
        resultText: result.result_text,
        tooLarge: false,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "未知錯誤";
      return {
        ok: false,
        error: `處理失敗：${message}`,
        message: "",
        filename: null,
        fileSize: null,
        base64: null,
        resultText: null,
        tooLarge: false,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },

  async runHealth() {
    const libreofficePath = ["/usr/bin/libreoffice", "/usr/bin/soffice"].find((p) =>
      existsSync(p),
    );
    let libreofficeVersion: string | null = null;
    if (libreofficePath) {
      const { stdout } = await runCommand([libreofficePath, "--version"], 30).catch(
        () => ({ exitCode: 1, stdout: "", stderr: "" }),
      );
      libreofficeVersion = stdout.trim().split("\n")[0]?.trim() || null;
    }
    const notoCjk = [
      "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
      "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
    ].some((p) => existsSync(p));
    const probe = [
      "import json, sys, importlib.util",
      "mods = ['pypdf','pypdfium2','PIL','pikepdf','pillow_heif','rapidocr_onnxruntime','pdf2docx','pdfplumber','openpyxl']",
      "print(json.dumps({'python': sys.version.split()[0], 'packages': {m: importlib.util.find_spec(m) is not None for m in mods}}))",
    ].join("; ");
    let pythonVersion: string | null = null;
    let packages: Record<string, boolean> = {};
    const { stdout } = await runCommand([PYTHON, "-c", probe], 30).catch(() => ({
      exitCode: 1,
      stdout: "",
      stderr: "",
    }));
    try {
      const parsed = JSON.parse(stdout.trim()) as {
        python: string;
        packages: Record<string, boolean>;
      };
      pythonVersion = parsed.python;
      packages = parsed.packages;
    } catch {
      // Leave nulls/empty: health display shows what could not be verified.
    }
    return {
      libreoffice: Boolean(libreofficePath),
      libreofficeVersion,
      notoCjk,
      pythonVersion,
      packages,
    };
  },
});
