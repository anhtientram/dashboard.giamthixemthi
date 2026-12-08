// js/schedule-ocr.js
// PDF (text + scanned) and Image (JPG/JPEG/PNG) OCR recognizer & Vietnamese exam schedule normalizer.

import { ensurePdfJs, nextId, parseExcludedSpec } from './importers.js';
import { normalizePeriodOfDay, normalizeWeekdayToken } from './smart-filter.js';
import { compareRoomNames, stripAccentsUpper } from './subjects.js';

let _tesseractPromise = null;
async function ensureTesseract() {
  if (window.Tesseract) return window.Tesseract;
  if (_tesseractPromise) return _tesseractPromise;

  _tesseractPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    script.onload = () => {
      if (window.Tesseract) resolve(window.Tesseract);
      else reject(new Error('Không khởi tạo được Tesseract OCR.'));
    };
    script.onerror = () => {
      _tesseractPromise = null;
      reject(
        new Error(
          'Không tải được thư viện OCR ảnh từ CDN (có thể máy đang offline). Bạn vẫn có thể dán nội dung bảng lịch thi hoặc nhập từng ca trực tiếp bên dưới.'
        )
      );
    };
    document.head.appendChild(script);
  });
  return _tesseractPromise;
}

export async function runTesseractOcr(imageSource, onProgress = null) {
  const Tesseract = await ensureTesseract();
  const logger = (m) => {
    if (onProgress && m && typeof m.progress === 'number') {
      const pct = Math.round(m.progress * 100);
      onProgress(pct, m.status === 'recognizing text' ? `Đang nhận diện chữ (${pct}%)...` : `Đang tải mô hình OCR tiếng Việt (${pct}%)...`);
    }
  };
  let worker = null;
  try {
    worker = await Tesseract.createWorker('vie', 1, { logger });
  } catch {
    worker = await Tesseract.createWorker('eng', 1, { logger });
  }
  try {
    const res = await worker.recognize(imageSource);
    return res?.data?.text || '';
  } finally {
    await worker.terminate().catch(() => {});
  }
}

/**
 * Fallback lightweight PDF text extractor (no external library needed) for uncompressed/Flate streams.
 */
async function extractPdfTextOfflineFallback(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const latin = new TextDecoder('latin1').decode(bytes);
  const chunks = [];

  const extractLiteralText = (streamText) => {
    const parts = [];
    const regex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")/g;
    let m;
    while ((m = regex.exec(streamText)) !== null) {
      let s = m[1]
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '')
        .replace(/\\t/g, ' ')
        .replace(/\\([()\\])/g, '$1');
      if (s.trim()) parts.push(s);
    }
    return parts.join(' ');
  };

  // Direct text literals
  const direct = extractLiteralText(latin);
  if (direct.trim()) chunks.push(direct);

  // Try DecompressionStream('deflate') on FlateDecode streams
  if (typeof DecompressionStream !== 'undefined') {
    let pos = 0;
    while (pos < latin.length) {
      const sIdx = latin.indexOf('stream', pos);
      if (sIdx < 0) break;
      let start = sIdx + 6;
      if (latin[start] === '\r' && latin[start + 1] === '\n') start += 2;
      else if (latin[start] === '\n' || latin[start] === '\r') start += 1;
      const eIdx = latin.indexOf('endstream', start);
      if (eIdx < 0) break;
      const slice = bytes.subarray(start, eIdx);
      try {
        const ds = new DecompressionStream('deflate');
        const writer = ds.writable.getWriter();
        const wp = writer.write(slice).then(() => writer.close());
        const reader = ds.readable.getReader();
        const out = [];
        let len = 0;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          out.push(value);
          len += value.byteLength;
        }
        await wp;
        const merged = new Uint8Array(len);
        let off = 0;
        out.forEach((b) => {
          merged.set(b, off);
          off += b.byteLength;
        });
        const decoded = new TextDecoder('utf-8', { fatal: false }).decode(merged);
        const lit = extractLiteralText(decoded);
        if (lit.trim()) chunks.push(lit);
      } catch {
        // Not deflate or malformed slice — skip
      }
      pos = eIdx + 9;
    }
  }

  return chunks.join('\n').trim();
}

export async function extractScheduleFromPdf(arrayBuffer, onProgress = null) {
  let pdfjsLib = null;
  try {
    pdfjsLib = await ensurePdfJs();
  } catch (err) {
    if (onProgress) onProgress(30, 'Đang dùng trình trích xuất PDF nội bộ...');
    const fallbackText = await extractPdfTextOfflineFallback(arrayBuffer);
    if (fallbackText && fallbackText.length >= 15) {
      return { rawText: fallbackText, pageCount: 1, engine: 'pdf-offline-fallback' };
    }
    throw err;
  }

  if (onProgress) onProgress(15, 'Đang đọc các trang PDF...');
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) }).promise;
  const pageCount = pdf.numPages || 1;
  const lineTexts = [];

  for (let p = 1; p <= pageCount; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const items = content.items
      .filter((it) => it.str && it.str.trim())
      .map((it) => ({
        str: it.str.trim(),
        x: it.transform[4],
        y: it.transform[5],
      }));

    const buckets = [];
    for (const it of items) {
      let b = buckets.find((x) => Math.abs(x.y - it.y) <= 4);
      if (!b) {
        b = { y: it.y, items: [] };
        buckets.push(b);
      }
      b.items.push(it);
    }
    buckets.sort((a, b) => b.y - a.y);
    buckets.forEach((b) => {
      b.items.sort((a, c) => a.x - c.x);
      lineTexts.push(b.items.map((x) => x.str).join('  '));
    });
  }

  const combinedText = lineTexts.join('\n').trim();
  if (combinedText.replace(/\s+/g, '').length >= 35) {
    if (onProgress) onProgress(100, 'Đã trích xuất văn bản PDF.');
    return { rawText: combinedText, pageCount, engine: 'pdf.js-text' };
  }

  // Scanned PDF: render pages to canvas and OCR
  const maxOcrPages = Math.min(pageCount, 5);
  const ocrPages = [];
  for (let p = 1; p <= maxOcrPages; p++) {
    if (onProgress) onProgress(Math.round((p - 1) * (100 / maxOcrPages)), `PDF dạng ảnh scan — đang OCR trang ${p}/${maxOcrPages}...`);
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 2.0 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;
    const text = await runTesseractOcr(canvas, (pct, msg) => {
      if (onProgress) onProgress(Math.round(((p - 1 + pct / 100) / maxOcrPages) * 100), `Trang ${p}/${maxOcrPages}: ${msg}`);
    });
    if (text.trim()) ocrPages.push(text);
  }

  return {
    rawText: ocrPages.join('\n'),
    pageCount,
    engine: 'pdf.js+tesseract-ocr',
  };
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error('Không đọc được file ảnh.'));
    reader.readAsDataURL(file);
  });
}

async function recognizeScheduleViaGemini(file, apiKey) {
  const base64Data = await fileToBase64(file);
  const prompt =
    'Hãy trích xuất toàn bộ bảng lịch thi trong ảnh này thành văn bản từng dòng, mỗi ca 1 dòng theo cấu trúc: ' +
    'Ngày | Thứ | Buổi (Sáng/Chiều/Tối) | Môn thi | Khối | Giờ | Số phòng | Danh sách phòng. ' +
    'Giữ nguyên tiếng Việt có dấu, chỉ xuất nội dung trích xuất được.';
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              { inline_data: { mime_type: file.type || 'image/png', data: base64Data } },
            ],
          },
        ],
      }),
    }
  );
  if (!resp.ok) {
    throw new Error(`Gemini API trả về lỗi (${resp.status}).`);
  }
  const json = await resp.json();
  const txt = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return txt.trim();
}

export async function extractScheduleFromImage(file, onProgress = null, options = {}) {
  const apiKey = String(options.geminiApiKey || '').trim();
  if (apiKey) {
    if (onProgress) onProgress(30, 'Đang gửi ảnh tới Gemini Vision AI...');
    try {
      const rawText = await recognizeScheduleViaGemini(file, apiKey);
      if (onProgress) onProgress(100, 'Gemini AI đã nhận diện xong.');
      return { rawText, pageCount: 1, engine: 'gemini-vision' };
    } catch (err) {
      if (onProgress) onProgress(40, `AI Vision lỗi (${err.message}), chuyển sang Tesseract OCR...`);
    }
  }

  const rawText = await runTesseractOcr(file, onProgress);
  return { rawText, pageCount: 1, engine: 'tesseract-vie' };
}

// ============================================================================
// ROOM LIST GENERATOR & VIETNAMESE SCHEDULE TEXT NORMALIZER
// ============================================================================
export function expandRoomListFromCount(count, excludedSpec = '13', startNum = 1, prefix = 'P') {
  const n = Math.max(1, Number(count) || 1);
  const excluded = parseExcludedSpec(excludedSpec);
  const rooms = [];
  let num = Math.max(1, Number(startNum) || 1);
  while (rooms.length < n) {
    const name = `${prefix}${num}`;
    if (!excluded.has(String(num)) && !excluded.has(name.toUpperCase())) {
      rooms.push(name);
    }
    num++;
  }
  return rooms;
}

export function parseRoomListInput(str, fallbackCount = 10, excludedSpec = '13') {
  const raw = String(str || '').trim();
  if (!raw) return expandRoomListFromCount(fallbackCount, excludedSpec);
  const excluded = parseExcludedSpec(excludedSpec);
  const out = [];
  const seen = new Set();

  const addRoom = (r) => {
    const clean = r.trim();
    if (!clean) return;
    const up = clean.toUpperCase();
    const numOnly = up.replace(/^P/i, '');
    if (excluded.has(up) || excluded.has(numOnly)) return;
    if (!seen.has(up)) {
      seen.add(up);
      out.push(clean);
    }
  };

  raw.split(/[,;\n]+/).forEach((tok) => {
    const t = tok.trim();
    if (!t) return;
    const rangeM = t.match(/^P?(\d+)\s*[-–~]\s*P?(\d+)$/i);
    if (rangeM) {
      const a = parseInt(rangeM[1], 10);
      const b = parseInt(rangeM[2], 10);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
        addRoom(`P${i}`);
      }
    } else if (/^\d+$/.test(t)) {
      addRoom(`P${t}`);
    } else {
      addRoom(t);
    }
  });

  if (out.length === 0) return expandRoomListFromCount(fallbackCount, excludedSpec);
  out.sort(compareRoomNames);
  return out;
}

function inferWeekdayFromDateStr(dateStr) {
  const m = String(dateStr || '').match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?$/);
  if (!m) return '';
  const d = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10) - 1;
  const yr = m[3] ? (m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10)) : new Date().getFullYear();
  const dt = new Date(yr, mo, d);
  if (Number.isNaN(dt.getTime())) return '';
  const map = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
  return map[dt.getDay()] || '';
}

function cleanOcrVietnameseArtifacts(text) {
  return String(text || '')
    .normalize('NFC')
    .replace(/\bThu\s*([2-7])/gi, 'Thứ $1')
    .replace(/\bThư\s*([2-7])/gi, 'Thứ $1')
    .replace(/\bThu\s+Hai\b/gi, 'Thứ Hai')
    .replace(/\bThu\s+Ba\b/gi, 'Thứ Ba')
    .replace(/\bThu\s+Tu\b/gi, 'Thứ Tư')
    .replace(/\bThu\s+Nam\b/gi, 'Thứ Năm')
    .replace(/\bThu\s+Sau\b/gi, 'Thứ Sáu')
    .replace(/\bThu\s+Bay\b/gi, 'Thứ Bảy')
    .replace(/\bSang\b/gi, 'Sáng')
    .replace(/\bChieu\b/gi, 'Chiều')
    .replace(/\bToi\b/gi, 'Tối')
    .replace(/\bToan\b/gi, 'Toán')
    .replace(/\bNgu\s*van\b/gi, 'Ngữ văn')
    .replace(/\bVat\s*li\b/gi, 'Vật lí')
    .replace(/\bVat\s*ly\b/gi, 'Vật lý')
    .replace(/\bHoa\s*hoc\b/gi, 'Hoá học')
    .replace(/\bSinh\s*hoc\b/gi, 'Sinh học')
    .replace(/\bLich\s*su\b/gi, 'Lịch sử')
    .replace(/\bDia\s*li\b/gi, 'Địa lí')
    .replace(/\bTieng\s*anh\b/gi, 'Tiếng Anh');
}

const KNOWN_SUBJECT_REGEX =
  /(Ngữ\s*văn|Toán(?:\s*học)?|Tiếng\s*Anh|Ngoại\s*ngữ|Vật\s*l[íy]|Hoá(?:\s*học)?|Hóa(?:\s*học)?|Sinh(?:\s*học)?|Lịch\s*sử|Địa(?:\s*l[íy])?|GDKT[-\s&]*PL|KTPL|GDCD|Tin\s*học|Công\s*nghệ|(?:[A-ZÀ-Ỹa-zà-ỹ]+\s*\/\s*[A-ZÀ-Ỹa-zà-ỹ]+(?:[-\s\/]+[A-ZÀ-Ỹa-zà-ỹ]+)*))/i;

/**
 * Parses extracted PDF/OCR/pasted exam schedule text into normalized unconfirmed candidate shifts.
 */
export function parseScheduleTextToShifts(rawText, options = {}) {
  const defaultRoomCount = Math.max(1, Number(options.defaultRoomCount) || 10);
  const excludedSpec = options.excludedSpec ?? '13';
  const source = options.source || 'ocr';
  const cleanedText = cleanOcrVietnameseArtifacts(rawText);
  const lines = cleanedText
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const shifts = [];
  let stickyDate = '';
  let stickyWeekday = '';

  for (const line of lines) {
    const up = stripAccentsUpper(line);
    // Skip pure table header rows
    if (
      (up.includes('NGÀY THI') && up.includes('MÔN THI')) ||
      (up.includes('STT') && up.includes('BUỔI') && up.includes('SỐ PHÒNG')) ||
      up.startsWith('LỊCH KIỂM TRA') ||
      up.startsWith('LICH KIEM TRA') ||
      up.startsWith('TRUNG TÂM') ||
      up.startsWith('SỞ GIÁO DỤC')
    ) {
      continue;
    }

    // Extract date
    const dateM = line.match(/\b(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/);
    const lineDate = dateM ? dateM[1] : '';
    if (lineDate) stickyDate = lineDate;

    // Extract weekday
    const wdM = line.match(/\b(Thứ\s*(?:Hai|Ba|Tư|Năm|Sáu|Bảy|[2-7])|Chủ\s*Nhật|T[2-7]|CN)\b/i);
    const lineWeekday = wdM ? normalizeWeekdayToken(wdM[1]) : lineDate ? inferWeekdayFromDateStr(lineDate) : '';
    if (lineWeekday) stickyWeekday = lineWeekday;

    // Extract time window (e.g. 07:30 - 09:00 or 7g30-9g00)
    let startTime = '';
    let endTime = '';
    const timeRangeM = line.match(/(\d{1,2}[:hg]\d{2})\s*[-–~đến]+\s*(\d{1,2}[:hg]\d{2})/i);
    if (timeRangeM) {
      startTime = timeRangeM[1].replace(/[hg]/i, ':').padStart(5, '0');
      endTime = timeRangeM[2].replace(/[hg]/i, ':').padStart(5, '0');
    } else {
      const singleTimeM = line.match(/\b(\d{1,2}[:hg]\d{2})\b/i);
      if (singleTimeM) startTime = singleTimeM[1].replace(/[hg]/i, ':').padStart(5, '0');
    }

    // Extract period of day
    let periodOfDay = '';
    if (/\bSáng\b/i.test(line)) periodOfDay = 'Sáng';
    else if (/\bChiều\b/i.test(line)) periodOfDay = 'Chiều';
    else if (/\bTối\b/i.test(line)) periodOfDay = 'Tối';
    else if (startTime) {
      const hr = parseInt(startTime.split(':')[0], 10);
      periodOfDay = hr < 12 ? 'Sáng' : hr < 17 ? 'Chiều' : 'Tối';
    }

    // Extract grade (Khối 10 / 11 / 12)
    let grade = '';
    const gradeM = line.match(/\b(?:Khối|K)\s*(10|11|12)\b/i);
    if (gradeM) grade = `Khối ${gradeM[1]}`;

    // Extract room list or room count
    let roomList = [];
    let roomCount = 0;
    const roomRangeExplicit = line.match(/(?:Phòng\s*(?:thi)?\s*[:\-]?\s*)?(P\d+\s*[-–~]\s*P\d+(?:\s*,\s*P?\d+)*)/i);
    const roomCsvExplicit = line.match(/(?:Phòng\s*[:\-]?\s*)(P\d+(?:\s*,\s*P?\d+)+)/i);
    const roomCntM =
      line.match(/(\d{1,2})\s*phòng\b/i) ||
      line.match(/Số\s*phòng\s*[:\-]?\s*(\d{1,2})\b/i);

    if (roomRangeExplicit) {
      roomList = parseRoomListInput(roomRangeExplicit[1], defaultRoomCount, excludedSpec);
      roomCount = roomList.length;
    } else if (roomCsvExplicit) {
      roomList = parseRoomListInput(roomCsvExplicit[1], defaultRoomCount, excludedSpec);
      roomCount = roomList.length;
    } else if (roomCntM) {
      roomCount = Math.max(1, parseInt(roomCntM[1], 10));
      roomList = expandRoomListFromCount(roomCount, excludedSpec);
    }

    // Extract subject
    let subject = '';
    // Support delimiter-separated lines: pipe / tab / semicolon / CSV
    const delimParts = line.split(/\s*[|\t;]\s*/).filter(Boolean);
    if (delimParts.length >= 3) {
      for (const part of delimParts) {
        if (!subject && KNOWN_SUBJECT_REGEX.test(part) && !/^(Thứ|Chủ|Sáng|Chiều|Tối|\d{1,2}\/)/i.test(part)) {
          subject = part.trim();
        }
        if (!roomCount && /^\d{1,2}$/.test(part.trim()) && Number(part.trim()) > 0 && Number(part.trim()) <= 60) {
          roomCount = Number(part.trim());
        }
      }
    }
    if (!subject) {
      const subjM = line.match(KNOWN_SUBJECT_REGEX);
      if (subjM) subject = subjM[1].trim();
    }

    // Need at least a subject OR explicit weekday+period to treat line as an exam shift
    if (!subject && !(lineWeekday && periodOfDay)) continue;

    if (!periodOfDay) periodOfDay = 'Sáng';
    if (!roomCount) {
      roomCount = defaultRoomCount;
      roomList = expandRoomListFromCount(roomCount, excludedSpec);
    } else if (roomList.length === 0) {
      roomList = expandRoomListFromCount(roomCount, excludedSpec);
    }

    shifts.push({
      id: nextId('shift'),
      date: lineDate || stickyDate || '',
      weekday: lineWeekday || stickyWeekday || 'Thứ Hai',
      periodOfDay: normalizePeriodOfDay(periodOfDay),
      subject: subject || 'Chưa rõ môn',
      grade,
      startTime: startTime || (periodOfDay === 'Sáng' ? '07:30' : periodOfDay === 'Chiều' ? '13:30' : '18:00'),
      endTime: endTime || (periodOfDay === 'Sáng' ? '09:00' : periodOfDay === 'Chiều' ? '15:00' : '19:30'),
      roomCount: roomList.length,
      roomList,
      note: '',
      source,
      confirmed: false,
    });
  }

  return shifts;
}
