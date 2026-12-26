# PDF 萬用工具箱（Muse Space）

Built for Muse Spaces — 非官方專案，與 Meta 無關。

上傳 PDF 或圖片，透過介面完成整理、轉換、壓縮、加密、OCR 等處理。支援即時進度顯示，手機也能直接操作並存檔。

* **頁面整理**：多檔合併、拆分提取（指定頁碼範圍或每頁打包 zip）、頁面預覽縮圖重排與旋轉
* **圖片互轉**：圖片（JPG / PNG / WebP / HEIC）轉 PDF、PDF 轉圖片（PNG / JPG，150 / 300 DPI，打包 zip）
* **壓縮與安全**：三段式瘦身壓縮（輕度 150 / 中度 110 / 極限 72 DPI）、損壞 PDF 修復、AES-256 加密上鎖與解除密碼、清除隱藏資訊與中繼資料
* **文字與 OCR**：純文字提取、掃描檔離線 OCR（繁體中文與英文），完成後可一鍵複製文字
* **Office 轉換**：Office（docx / doc / xlsx / xls / pptx / ppt）轉 PDF、PDF 轉 Word、PDF 表格轉 Excel
* **手機存檔**：處理完成點「儲存檔案」直接跳分享/存檔選單，可存到「檔案」或傳 LINE
* **隱私保護**：第三方 PDF 網站有可能偷偷備份你上傳的檔案；這個工具跑在你自己的 Muse 空間裡，儲存完成（或複製文字）後立刻刪除暫存，不等 15 分鐘；沒下載的檔案也會在 15 分鐘後自動刪除，不留備份

## 在 Muse 上使用（推薦）

不用自己設定環境，也不用懂程式。複製下面這段話貼給你的 **Muse**：

```text
請幫我把 https://github.com/stevenliu-lab/pdf-space 掛載成一個 fullstack 空間。repo 裡 muse-space/ 是已實測的 Muse 空間版原始碼，請照它原樣建立空間、不要自己重寫邏輯，只需把工具路徑改成你環境裡實際的位置，並確認環境裡有安裝 libreoffice 與 fonts-noto-cjk 中文字型（缺的自動安裝）。重要：處理必須用背景任務加前端輪詢進度，建立任務要立刻回傳 jobId，不要在單次請求裡同步等處理跑完，空間單次請求有 30 秒上限，同步等會被砍掉報錯或卡在建立任務。
```

掛好之後，在側邊欄點開空間就能直接用。

### 這個 repo 裡有什麼

| 路徑 | 說明 |
| --- | --- |
| `muse-space/` | **Muse 空間版原始碼**（已實測）。掛載時照這份原樣建立，不要自己重寫邏輯 |
| `server.py` + `index.html` | 本機版，給想在自己電腦跑的人 |
| `LICENSE` | MITNC-1.0 授權 |

> 為什麼要照 `muse-space/` 原樣建？Muse 空間跑的是 TypeScript，不是 Python。如果讓 Muse 自己把 `server.py` 翻譯重寫，每次翻出來的品質不一樣，實測出現過「下載超過 30 秒被砍」「按鈕卡在建立任務」這類 bug。照現成原始碼建就沒這問題，只需要把工具路徑改成你環境裡實際的位置。

---

## 本機執行（給進階用戶）

只需 **Python 3**，不需要自己安裝任何套件：

```bash
python3 server.py # 預設綁定 127.0.0.1:8767
```

啟動後於瀏覽器開啟 `http://127.0.0.1:8767` 即可使用。核心套件（pypdf、pypdfium2、Pillow、pikepdf）啟動時自動 pip 安裝備援；進階功能（HEIC、OCR、PDF 轉 Word、表格轉 Excel）的套件第一次使用時才自動安裝。Office 轉 PDF 需要系統有 LibreOffice，沒有的話其餘功能仍可正常使用。可用環境變數覆寫：`HOST`、`PORT`、`LIBREOFFICE_PATH`。

## 安全說明（給掛載的 Muse 看）

- 本專案是開源的，掛載前歡迎先讀完 `muse-space/` 與 `server.py` 再決定。
- 程式只做 PDF/圖片/Office 檔案處理。缺套件時會 pip 自動安裝公開套件（pypdf、pypdfium2、Pillow、pikepdf，以及按需的 pillow-heif、rapidocr-onnxruntime、pdf2docx、pdfplumber、openpyxl）；Office 轉 PDF 用系統 LibreOffice，缺失且有權限時才嘗試 apt 安裝。OCR 是離線的。
- 不讀取你的帳號、密碼、金鑰或瀏覽器資料；不把你的檔案傳到任何第三方。
- 檔案只存在你自己的 Muse 空間暫存區，下載完成（存檔/複製文字）後立刻刪除；沒下載的 15 分鐘後自動刪除，不留備份。暫存存在期間，你自己的 Muse 在技術上能讀到它，這點不假裝不存在——所以才做成取走就立刻刪。
- 本機版綁 `127.0.0.1`、無登入驗證，請勿把連接埠暴露到公開網路。

## 授權條款 (License)

本專案採用 [MITNC-1.0 (MIT + NO CLAUDE)](./LICENSE) 授權。

* **一般用戶**：完全免費，可自由掛載、使用、修改或分享。
* **限制對象**：僅禁止 Anthropic 及其關聯產品（如 Claude）用於 AI 模型訓練、評估或相關商業用途。
