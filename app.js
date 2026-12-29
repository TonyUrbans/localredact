(() => {
  const state = {
    pdfDoc: null,
    pdfBytes: null,
    fileName: "document.pdf",
    pageNum: 1,
    totalPages: 0,
    mode: "black", // "black" | "blur" | "delete"
    scrollMode: false,
    redactions: {}, // { [pageNum]: Array<{ x, y, w, h, mode }> } normalized 0..1
    drawing: false,
    startX: 0,
    startY: 0,
    currentRect: null,
    viewportScale: 1.5,
  };

  const els = {
    dropzone: document.getElementById("dropzone"),
    pdfInput: document.getElementById("pdf-input"),
    selectFileBtn: document.getElementById("select-file-btn"),
    samplePdfBtn: document.getElementById("sample-pdf-btn"),
    workspace: document.getElementById("workspace"),
    toolAlert: document.getElementById("tool-alert"),
    pdfCanvas: document.getElementById("pdf-canvas"),
    overlayCanvas: document.getElementById("overlay-canvas"),
    modeBlack: document.getElementById("mode-black"),
    modeBlur: document.getElementById("mode-blur"),
    modeDelete: document.getElementById("mode-delete"),
    scrollToggleBtn: document.getElementById("scroll-toggle-btn"),
    zoomOutBtn: document.getElementById("zoom-out-btn"),
    zoomInBtn: document.getElementById("zoom-in-btn"),
    zoomLabel: document.getElementById("zoom-label"),
    autoPiiBtn: document.getElementById("auto-pii-btn"),
    undoBtn: document.getElementById("undo-btn"),
    clearPageBtn: document.getElementById("clear-page-btn"),
    changeFileBtn: document.getElementById("change-file-btn"),
    prevPageBtn: document.getElementById("prev-page-btn"),
    nextPageBtn: document.getElementById("next-page-btn"),
    pageIndicator: document.getElementById("page-indicator"),
    fileMetaInfo: document.getElementById("file-meta-info"),
    boxCountInfo: document.getElementById("box-count-info"),
    stripMetaCheck: document.getElementById("strip-meta-check"),
    dpiSelect: document.getElementById("dpi-select"),
    exportBtn: document.getElementById("export-btn"),
    exportReport: document.getElementById("export-report"),
    verifySection: document.getElementById("verify-section"),
    verifyBtn: document.getElementById("verify-btn"),
    verifyInput: document.getElementById("verify-input"),
    verifyResult: document.getElementById("verify-result"),
    infoModal: document.getElementById("info-modal"),
    modalTitle: document.getElementById("modal-title"),
    modalBody: document.getElementById("modal-body"),
    modalClose: document.getElementById("modal-close"),
  };

  function logUxEvent(name, detail = "") {
    try {
      const key = "localredact_ux_metrics";
      const data = JSON.parse(localStorage.getItem(key) || "{}");
      data[name] = (data[name] || 0) + 1;
      data.lastEvent = { name, detail, ts: new Date().toISOString() };
      localStorage.setItem(key, JSON.stringify(data));
    } catch (_) {
      // ignore storage errors in restricted contexts
    }
  }

  function showAlert(message, isError = false) {
    if (!els.toolAlert) return;
    if (!message) {
      els.toolAlert.classList.add("hidden");
      els.toolAlert.textContent = "";
      return;
    }
    els.toolAlert.textContent = message;
    els.toolAlert.className = isError ? "tool-alert error" : "tool-alert";
  }

  function initPdfWorker() {
    if (window.pdfjsLib) {
      const isExt = window.location.protocol === "chrome-extension:";
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = isExt
        ? "vendor/pdf.worker.min.js"
        : "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    }
  }

  async function buildSampleBankPdf() {
    const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
    const doc = await PDFDocument.create();
    doc.setTitle("Monthly Bank Statement - Confidential");
    doc.setAuthor("Alex Morgan (Internal Export)");
    doc.setCreator("Corporate Billing System v4.2");
    doc.setProducer("Sample PDF Generator");

    const page = doc.addPage([595, 842]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);

    page.drawText("FIRST NATIONAL BANK - MONTHLY STATEMENT", {
      x: 50,
      y: 770,
      size: 16,
      font: bold,
      color: rgb(0.06, 0.09, 0.16),
    });

    const lines = [
      "Account Holder: Alex Morgan",
      "SSN (Last 4 / Full): 123-45-6789",
      "Card Number: 4111-2222-3333-4444",
      "Email: alex.morgan@company.com",
      "US Phone: (415) 555-0192 | Intl: +7 (912) 555-01-92",
      "Statement Period: Nov 01, 2026 - Nov 30, 2026",
      "Ending Balance: $14,820.50",
      "",
      "Tip: Click 'Auto-Detect PII' or draw boxes over any line,",
      "then click 'Burn & Download Safe PDF' to destroy the text layer.",
    ];

    lines.forEach((text, i) => {
      page.drawText(text, {
        x: 50,
        y: 720 - i * 26,
        size: 12,
        font: i < 5 ? bold : font,
        color: rgb(0.15, 0.2, 0.28),
      });
    });

    return await doc.save();
  }

  async function loadPdfFromBytes(bytes, name) {
    initPdfWorker();
    showAlert("");
    try {
      state.pdfBytes = new Uint8Array(bytes);
      state.fileName = name || "document.pdf";
      state.pageNum = 1;
      state.redactions = {};
      if (els.exportReport) els.exportReport.classList.add("hidden");

      const loadingTask = window.pdfjsLib.getDocument({ data: state.pdfBytes.slice() });
      state.pdfDoc = await loadingTask.promise;
      state.totalPages = state.pdfDoc.numPages;

      els.dropzone.classList.add("hidden");
      els.workspace.classList.remove("hidden");
      els.fileMetaInfo.textContent = `${state.fileName} (${Math.round(state.pdfBytes.byteLength / 1024)} KB, 0 bytes uploaded)`;
      logUxEvent("pdf_loaded", `${state.totalPages}p`);

      await renderCurrentPage();
    } catch (err) {
      logUxEvent("load_error", err && err.name ? err.name : "unknown");
      const isPassword = err && (err.name === "PasswordException" || /password/i.test(err.message || ""));
      const msg = isPassword
        ? "This PDF is password-protected. Unlock it locally first before redacting."
        : "Could not open this file. Please choose a valid, uncorrupted PDF document.";
      if (els.workspace) els.workspace.classList.remove("hidden");
      showAlert(msg, true);
    }
  }

  async function renderCurrentPage() {
    if (!state.pdfDoc) return;
    const page = await state.pdfDoc.getPage(state.pageNum);
    const viewport = page.getViewport({ scale: state.viewportScale });

    els.pdfCanvas.width = viewport.width;
    els.pdfCanvas.height = viewport.height;
    els.overlayCanvas.width = viewport.width;
    els.overlayCanvas.height = viewport.height;

    const ctx = els.pdfCanvas.getContext("2d");
    await page.render({ canvasContext: ctx, viewport }).promise;

    els.pageIndicator.textContent = `Page ${state.pageNum} of ${state.totalPages}`;
    els.prevPageBtn.disabled = state.pageNum <= 1;
    els.nextPageBtn.disabled = state.pageNum >= state.totalPages;
    if (els.zoomLabel) {
      els.zoomLabel.textContent = `${Math.round((state.viewportScale / 1.5) * 100)}%`;
    }

    drawOverlay();
  }

  function getPageBoxes(pageNum) {
    if (!state.redactions[pageNum]) {
      state.redactions[pageNum] = [];
    }
    return state.redactions[pageNum];
  }

  function drawOverlay() {
    const ctx = els.overlayCanvas.getContext("2d");
    const w = els.overlayCanvas.width;
    const h = els.overlayCanvas.height;
    ctx.clearRect(0, 0, w, h);

    const boxes = getPageBoxes(state.pageNum);
    boxes.forEach((box) => drawSingleBox(ctx, box, w, h));

    if (state.currentRect) {
      drawSingleBox(ctx, state.currentRect, w, h, true);
    }

    els.boxCountInfo.textContent = `${boxes.length} redaction${boxes.length === 1 ? "" : "s"} on page`;
  }

  function drawSingleBox(ctx, box, canvasW, canvasH, isDraft = false) {
    const px = box.x * canvasW;
    const py = box.y * canvasH;
    const pw = box.w * canvasW;
    const ph = box.h * canvasH;

    if (box.mode === "blur") {
      ctx.fillStyle = isDraft ? "rgba(15, 23, 42, 0.35)" : "rgba(15, 23, 42, 0.55)";
      ctx.fillRect(px, py, pw, ph);
      ctx.strokeStyle = "#059669";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(px, py, pw, ph);
      ctx.setLineDash([]);
    } else {
      ctx.fillStyle = isDraft ? "rgba(15, 23, 42, 0.65)" : "#000000";
      ctx.fillRect(px, py, pw, ph);
      if (isDraft) {
        ctx.strokeStyle = "#059669";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(px, py, pw, ph);
      }
    }
  }

  function getPointerPos(evt) {
    const rect = els.overlayCanvas.getBoundingClientRect();
    const scaleX = els.overlayCanvas.width / rect.width;
    const scaleY = els.overlayCanvas.height / rect.height;
    const clientX = evt.touches ? evt.touches[0].clientX : evt.clientX;
    const clientY = evt.touches ? evt.touches[0].clientY : evt.clientY;
    return {
      x: Math.max(0, Math.min(els.overlayCanvas.width, (clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(els.overlayCanvas.height, (clientY - rect.top) * scaleY)),
    };
  }

  function onPointerDown(evt) {
    if (state.scrollMode) return;
    evt.preventDefault();
    const pos = getPointerPos(evt);

    if (state.mode === "delete") {
      const nx = pos.x / els.overlayCanvas.width;
      const ny = pos.y / els.overlayCanvas.height;
      const boxes = getPageBoxes(state.pageNum);
      for (let i = boxes.length - 1; i >= 0; i -= 1) {
        const b = boxes[i];
        if (nx >= b.x && nx <= b.x + b.w && ny >= b.y && ny <= b.y + b.h) {
          boxes.splice(i, 1);
          drawOverlay();
          return;
        }
      }
      return;
    }

    state.drawing = true;
    state.startX = pos.x;
    state.startY = pos.y;
    state.currentRect = null;
  }

  function onPointerMove(evt) {
    if (!state.drawing) return;
    evt.preventDefault();
    const pos = getPointerPos(evt);
    const x = Math.min(state.startX, pos.x) / els.overlayCanvas.width;
    const y = Math.min(state.startY, pos.y) / els.overlayCanvas.height;
    const w = Math.abs(pos.x - state.startX) / els.overlayCanvas.width;
    const h = Math.abs(pos.y - state.startY) / els.overlayCanvas.height;
    state.currentRect = { x, y, w, h, mode: state.mode };
    drawOverlay();
  }

  function onPointerUp() {
    if (!state.drawing) return;
    state.drawing = false;
    if (state.currentRect && state.currentRect.w > 0.008 && state.currentRect.h > 0.006) {
      getPageBoxes(state.pageNum).push(state.currentRect);
    }
    state.currentRect = null;
    drawOverlay();
  }

  function isLikelyPhone(candidate) {
    const trimmed = candidate.trim();
    if (/^\d{4}[-./]\d{1,2}[-./]\d{1,2}$/.test(trimmed)) return false;
    if (/^\d{1,2}[./]\d{1,2}[./]\d{2,4}$/.test(trimmed)) return false;
    const digits = trimmed.replace(/\D/g, "");
    return digits.length >= 10 && digits.length <= 15;
  }

  async function autoDetectPiiAllPages() {
    if (!state.pdfDoc) return;
    showAlert("");
    const activeDrawMode = state.mode === "blur" ? "blur" : "black";

    const piiRegexes = [
      { rx: /\b\d{3}-\d{2}-\d{4}\b/g, validate: null }, // US SSN
      { rx: /\b(?:\d[ -]*?){13,16}\b/g, validate: null }, // Payment card
      { rx: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, validate: null }, // IBAN
      { rx: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, validate: null }, // Email
      { rx: /(?:\+|(?<![\d.,]))(?:\+?\d[\d\s().-]{7,18}\d)/g, validate: isLikelyPhone }, // Intl / RU / US / EU phone
    ];

    let totalAdded = 0;
    let totalCharsScanned = 0;

    for (let p = 1; p <= state.totalPages; p += 1) {
      const page = await state.pdfDoc.getPage(p);
      const viewport = page.getViewport({ scale: 1.0 });
      const textContent = await page.getTextContent();

      const mapped = textContent.items
        .filter((item) => (item.str || "").trim().length > 0)
        .map((item) => {
          totalCharsScanned += item.str.trim().length;
          const tx = window.pdfjsLib.Util.transform(viewport.transform, item.transform);
          const fontHeight = Math.hypot(tx[2], tx[3]) || 12;
          return {
            str: item.str,
            x: tx[4],
            y: tx[5],
            width: item.width || 0,
            fontHeight,
          };
        });

      const lines = [];
      mapped.sort((a, b) => a.y - b.y || a.x - b.x);
      mapped.forEach((frag) => {
        const targetLine = lines.find((line) => Math.abs(line.y - frag.y) <= 4);
        if (targetLine) {
          targetLine.frags.push(frag);
        } else {
          lines.push({ y: frag.y, frags: [frag] });
        }
      });

      const boxes = getPageBoxes(p);

      lines.forEach((line) => {
        line.frags.sort((a, b) => a.x - b.x);
        let lineText = "";
        const spans = [];

        line.frags.forEach((frag) => {
          if (lineText.length > 0 && !lineText.endsWith(" ") && !frag.str.startsWith(" ")) {
            lineText += " ";
          }
          const start = lineText.length;
          lineText += frag.str;
          const end = lineText.length;
          spans.push({ start, end, frag });
        });

        piiRegexes.forEach(({ rx, validate }) => {
          rx.lastIndex = 0;
          let match;
          while ((match = rx.exec(lineText)) !== null) {
            const matchedText = match[0];
            if (validate && !validate(matchedText)) continue;

            const mStart = match.index;
            const mEnd = mStart + matchedText.length;
            const hitSpans = spans.filter((s) => s.end > mStart && s.start < mEnd);
            if (hitSpans.length === 0) continue;

            let minX = Infinity;
            let maxRight = -Infinity;
            let minY = Infinity;
            let maxFontH = 12;

            hitSpans.forEach((s) => {
              const f = s.frag;
              const spanLen = Math.max(1, s.end - s.start);
              const subStartRatio = Math.max(0, (mStart - s.start) / spanLen);
              const subEndRatio = Math.min(1, (mEnd - s.start) / spanLen);
              const left = f.x + f.width * subStartRatio;
              const right = f.x + f.width * subEndRatio;

              if (left < minX) minX = left;
              if (right > maxRight) maxRight = right;
              if (f.y < minY) minY = f.y;
              if (f.fontHeight > maxFontH) maxFontH = f.fontHeight;
            });

            const x = Math.max(0, (minX - 3) / viewport.width);
            const y = Math.max(0, (minY - maxFontH * 1.12) / viewport.height);
            const w = Math.min(1 - x, (maxRight - minX + 8) / viewport.width);
            const h = Math.min(1 - y, (maxFontH * 1.45) / viewport.height);

            const duplicate = boxes.some(
              (b) => Math.abs(b.x - x) < 0.01 && Math.abs(b.y - y) < 0.01 && Math.abs(b.w - w) < 0.02
            );
            if (!duplicate) {
              boxes.push({ x, y, w, h, mode: activeDrawMode });
              totalAdded += 1;
            }
          }
        });
      });
    }

    drawOverlay();
    const pageBoxes = getPageBoxes(state.pageNum);
    els.boxCountInfo.textContent = `${pageBoxes.length} redactions on page (auto-detected ${totalAdded} across ${state.totalPages} page(s))`;

    if (totalAdded === 0) {
      logUxEvent("pii_zero_hits", `chars=${totalCharsScanned}`);
      const msg =
        totalCharsScanned === 0
          ? "No selectable text found (this PDF appears to be a scanned image). Please draw boxes manually over sensitive areas."
          : "No SSNs, card numbers, IBANs, emails, or phone numbers matched automatically. Draw boxes manually over any text you want to hide.";
      showAlert(msg, false);
    } else {
      logUxEvent("pii_detected", `count=${totalAdded}`);
    }
  }

  function applyPixelateToRegion(ctx, px, py, pw, ph) {
    const x = Math.max(0, Math.floor(px));
    const y = Math.max(0, Math.floor(py));
    const w = Math.max(1, Math.floor(pw));
    const h = Math.max(1, Math.floor(ph));
    const blockSize = Math.max(8, Math.floor(Math.min(w, h) / 3));

    const imgData = ctx.getImageData(x, y, w, h);
    const data = imgData.data;

    for (let by = 0; by < h; by += blockSize) {
      for (let bx = 0; bx < w; bx += blockSize) {
        let r = 0;
        let g = 0;
        let b = 0;
        let count = 0;
        for (let dy = 0; dy < blockSize && by + dy < h; dy += 1) {
          for (let dx = 0; dx < blockSize && bx + dx < w; dx += 1) {
            const idx = ((by + dy) * w + (bx + dx)) * 4;
            r += data[idx];
            g += data[idx + 1];
            b += data[idx + 2];
            count += 1;
          }
        }
        const avgR = Math.round(r / count);
        const avgG = Math.round(g / count);
        const avgB = Math.round(b / count);
        for (let dy = 0; dy < blockSize && by + dy < h; dy += 1) {
          for (let dx = 0; dx < blockSize && bx + dx < w; dx += 1) {
            const idx = ((by + dy) * w + (bx + dx)) * 4;
            data[idx] = avgR;
            data[idx + 1] = avgG;
            data[idx + 2] = avgB;
            data[idx + 3] = 255;
          }
        }
      }
    }
    ctx.putImageData(imgData, x, y);
  }

  async function exportRedactedPdf() {
    if (!state.pdfDoc) return;
    const preset = document.body.getAttribute("data-default-preset") || "default";
    const totalBoxes = Object.values(state.redactions).reduce((acc, arr) => acc + arr.length, 0);

    if (totalBoxes === 0 && preset !== "flatten" && preset !== "metadata") {
      const proceed = window.confirm(
        "No redaction boxes were drawn. Export a flattened & metadata-wiped copy anyway?"
      );
      if (!proceed) return;
    }

    els.exportBtn.disabled = true;
    showAlert("");

    try {
      const dpi = Number(els.dpiSelect.value) || 200;
      const scale = dpi / 72;
      const outDoc = await window.PDFLib.PDFDocument.create();

      if (els.stripMetaCheck.checked) {
        outDoc.setTitle("");
        outDoc.setAuthor("");
        outDoc.setSubject("");
        outDoc.setKeywords([]);
        outDoc.setCreator("");
        outDoc.setProducer("");
      }

      for (let p = 1; p <= state.totalPages; p += 1) {
        els.exportBtn.textContent = `Burning page ${p} of ${state.totalPages}...`;
        const page = await state.pdfDoc.getPage(p);
        const baseViewport = page.getViewport({ scale: 1.0 });
        const renderViewport = page.getViewport({ scale });

        const offscreen = document.createElement("canvas");
        offscreen.width = Math.floor(renderViewport.width);
        offscreen.height = Math.floor(renderViewport.height);
        const ctx = offscreen.getContext("2d", { willReadFrequently: true });

        await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;

        const boxes = state.redactions[p] || [];
        boxes.forEach((box) => {
          const px = box.x * offscreen.width;
          const py = box.y * offscreen.height;
          const pw = box.w * offscreen.width;
          const ph = box.h * offscreen.height;

          if (box.mode === "blur") {
            applyPixelateToRegion(ctx, px, py, pw, ph);
          } else {
            ctx.fillStyle = "#000000";
            ctx.fillRect(px, py, pw, ph);
          }
        });

        const pngDataUrl = offscreen.toDataURL("image/png");
        const pngImage = await outDoc.embedPng(pngDataUrl);
        const outPage = outDoc.addPage([baseViewport.width, baseViewport.height]);
        outPage.drawImage(pngImage, {
          x: 0,
          y: 0,
          width: baseViewport.width,
          height: baseViewport.height,
        });
      }

      const outBytes = await outDoc.save();
      const verifyCheck = await inspectPdfBytes(outBytes);

      const blob = new Blob([outBytes], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `redacted_${state.fileName}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      logUxEvent("export_completed", `${state.totalPages}p_${totalBoxes}b`);
      els.exportReport.textContent =
        `Safe PDF downloaded (${Math.round(outBytes.byteLength / 1024)} KB) ` +
        `| ${verifyCheck.charCount} selectable characters remaining ` +
        `| Metadata ${els.stripMetaCheck.checked ? "wiped" : "kept"} ` +
        `| 0 bytes uploaded.`;
      els.exportReport.classList.remove("hidden");
    } catch (err) {
      logUxEvent("export_error", err && err.message ? err.message : "unknown");
      showAlert("Export failed due to browser memory limits. Try 150 DPI for very large documents.", true);
    } finally {
      els.exportBtn.disabled = false;
      els.exportBtn.textContent = "Burn & Download Safe PDF";
    }
  }

  async function inspectPdfBytes(bytes) {
    initPdfWorker();
    const doc = await window.pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
    let charCount = 0;
    for (let p = 1; p <= doc.numPages; p += 1) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      content.items.forEach((item) => {
        charCount += (item.str || "").replace(/\s+/g, "").length;
      });
    }
    const meta = await doc.getMetadata().catch(() => ({ info: {} }));
    const info = meta.info || {};
    const foundMetaKeys = ["Title", "Author", "Subject", "Creator", "Producer"].filter(
      (k) => info[k] && String(info[k]).trim().length > 0
    );

    return { pages: doc.numPages, charCount, foundMetaKeys, info };
  }

  async function runVerifyFile(file) {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const res = await inspectPdfBytes(buf);
      const isSafe = res.charCount === 0 && res.foundMetaKeys.length === 0;
      logUxEvent("verify_run", isSafe ? "safe" : "leaked");
      els.verifyResult.className = `verify-result ${isSafe ? "safe" : "warn"}`;
      els.verifyResult.innerHTML = isSafe
        ? `<strong>SAFE:</strong> 0 selectable characters and 0 hidden metadata fields found across ${res.pages} page(s).`
        : `<strong>TEXT OR METADATA DETECTED:</strong> Found <strong>${res.charCount}</strong> selectable text characters and metadata fields (${res.foundMetaKeys.join(", ") || "none"}) across ${res.pages} page(s). Use LocalRedact above to permanently flatten it.`;
      els.verifyResult.classList.remove("hidden");
    } catch (err) {
      logUxEvent("verify_error", err && err.name ? err.name : "unknown");
      els.verifyResult.className = "verify-result warn";
      els.verifyResult.textContent = "Could not inspect this file. Make sure it is a valid, unencrypted PDF.";
      els.verifyResult.classList.remove("hidden");
    }
  }

  function setActiveToolButton(mode) {
    state.mode = mode;
    if (els.modeBlack) els.modeBlack.classList.toggle("active", mode === "black");
    if (els.modeBlur) els.modeBlur.classList.toggle("active", mode === "blur");
    if (els.modeDelete) els.modeDelete.classList.toggle("active-danger", mode === "delete");
    if (els.overlayCanvas) {
      els.overlayCanvas.style.cursor = mode === "delete" ? "pointer" : "crosshair";
    }
  }

  function applyDefaultPreset() {
    let preset = document.body.getAttribute("data-default-preset") || "default";
    const hashMatch = window.location.hash.match(/preset=([a-z]+)/i);
    if (hashMatch) {
      preset = hashMatch[1].toLowerCase();
    }
    if (preset === "blur") {
      setActiveToolButton("blur");
    } else {
      setActiveToolButton("black");
    }
    if (preset === "metadata" && els.stripMetaCheck) {
      els.stripMetaCheck.checked = true;
    }
    if (preset === "bank" && els.autoPiiBtn) {
      els.autoPiiBtn.style.boxShadow = "0 0 0 2px #059669";
    }
  }

  function bindEvents() {
    if (els.selectFileBtn && els.pdfInput) {
      els.selectFileBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        els.pdfInput.click();
      });
    }

    if (els.dropzone && els.pdfInput) {
      els.dropzone.addEventListener("click", () => els.pdfInput.click());
      els.dropzone.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          els.pdfInput.click();
        }
      });

      els.dropzone.addEventListener("dragover", (e) => {
        e.preventDefault();
        els.dropzone.classList.add("dragover");
      });
      els.dropzone.addEventListener("dragleave", () => els.dropzone.classList.remove("dragover"));
      els.dropzone.addEventListener("drop", async (e) => {
        e.preventDefault();
        els.dropzone.classList.remove("dragover");
        const file = e.dataTransfer.files[0];
        if (file) {
          const buf = await file.arrayBuffer();
          await loadPdfFromBytes(buf, file.name);
        }
      });

      els.pdfInput.addEventListener("change", async (e) => {
        const file = e.target.files[0];
        if (file) {
          const buf = await file.arrayBuffer();
          await loadPdfFromBytes(buf, file.name);
        }
      });
    }

    if (els.samplePdfBtn) {
      els.samplePdfBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const bytes = await buildSampleBankPdf();
        await loadPdfFromBytes(bytes, "sample_bank_statement.pdf");
      });
    }

    if (els.modeBlack) els.modeBlack.addEventListener("click", () => setActiveToolButton("black"));
    if (els.modeBlur) els.modeBlur.addEventListener("click", () => setActiveToolButton("blur"));
    if (els.modeDelete) els.modeDelete.addEventListener("click", () => setActiveToolButton("delete"));

    if (els.scrollToggleBtn && els.overlayCanvas) {
      els.scrollToggleBtn.addEventListener("click", () => {
        state.scrollMode = !state.scrollMode;
        els.overlayCanvas.classList.toggle("overlay-scroll", state.scrollMode);
        els.scrollToggleBtn.classList.toggle("active", state.scrollMode);
        els.scrollToggleBtn.textContent = state.scrollMode ? "Scroll: ON" : "Scroll";
      });
    }

    if (els.zoomInBtn && els.zoomOutBtn) {
      els.zoomInBtn.addEventListener("click", async () => {
        state.viewportScale = Math.min(2.5, Number((state.viewportScale + 0.25).toFixed(2)));
        await renderCurrentPage();
      });
      els.zoomOutBtn.addEventListener("click", async () => {
        state.viewportScale = Math.max(0.75, Number((state.viewportScale - 0.25).toFixed(2)));
        await renderCurrentPage();
      });
    }

    if (els.autoPiiBtn) {
      els.autoPiiBtn.addEventListener("click", autoDetectPiiAllPages);
    }

    if (els.undoBtn) {
      els.undoBtn.addEventListener("click", () => {
        getPageBoxes(state.pageNum).pop();
        drawOverlay();
      });
    }

    if (els.clearPageBtn) {
      els.clearPageBtn.addEventListener("click", () => {
        state.redactions[state.pageNum] = [];
        drawOverlay();
      });
    }

    if (els.changeFileBtn) {
      els.changeFileBtn.addEventListener("click", () => {
        showAlert("");
        els.workspace.classList.add("hidden");
        els.dropzone.classList.remove("hidden");
        els.pdfInput.value = "";
      });
    }

    if (els.prevPageBtn && els.nextPageBtn) {
      els.prevPageBtn.addEventListener("click", async () => {
        if (state.pageNum > 1) {
          state.pageNum -= 1;
          await renderCurrentPage();
        }
      });

      els.nextPageBtn.addEventListener("click", async () => {
        if (state.pageNum < state.totalPages) {
          state.pageNum += 1;
          await renderCurrentPage();
        }
      });
    }

    if (els.overlayCanvas) {
      els.overlayCanvas.addEventListener("mousedown", onPointerDown);
      window.addEventListener("mousemove", onPointerMove);
      window.addEventListener("mouseup", onPointerUp);

      els.overlayCanvas.addEventListener("touchstart", onPointerDown, { passive: false });
      els.overlayCanvas.addEventListener("touchmove", onPointerMove, { passive: false });
      window.addEventListener("touchend", onPointerUp);
    }

    if (els.exportBtn) {
      els.exportBtn.addEventListener("click", exportRedactedPdf);
    }

    if (els.verifyBtn && els.verifyInput) {
      els.verifyBtn.addEventListener("click", () => els.verifyInput.click());
      els.verifyInput.addEventListener("change", async (e) => {
        await runVerifyFile(e.target.files[0]);
      });
    }

    if (els.verifySection) {
      els.verifySection.addEventListener("dragover", (e) => {
        e.preventDefault();
        els.verifySection.classList.add("dragover");
      });
      els.verifySection.addEventListener("dragleave", () => els.verifySection.classList.remove("dragover"));
      els.verifySection.addEventListener("drop", async (e) => {
        e.preventDefault();
        els.verifySection.classList.remove("dragover");
        await runVerifyFile(e.dataTransfer.files[0]);
      });
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    initPdfWorker();
    bindEvents();
    applyDefaultPreset();
  });
})();
