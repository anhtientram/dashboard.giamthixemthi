// js/zip-xlsx.js
// Zero-dependency pure-JS ZIP (read/write) + OOXML (.xlsx) reader & styled writer.

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

// ============================================================================
// CRC32
// ============================================================================
const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ============================================================================
// DEFLATE / INFLATE via CompressionStream / DecompressionStream
// ============================================================================
async function streamTransform(stream, inputBytes) {
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(inputBytes).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    out.set(ch, offset);
    offset += ch.byteLength;
  }
  return out;
}

async function deflateRaw(bytes) {
  if (typeof CompressionStream === 'undefined') {
    return { method: 0, data: bytes };
  }
  try {
    const out = await streamTransform(new CompressionStream('deflate-raw'), bytes);
    return { method: 8, data: out };
  } catch {
    return { method: 0, data: bytes };
  }
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Trình duyệt không hỗ trợ DecompressionStream (deflate-raw). Vui lòng dùng Chrome, Edge hoặc Safari mới.');
  }
  return streamTransform(new DecompressionStream('deflate-raw'), bytes);
}

// ============================================================================
// ZIP READER (parses Central Directory so Data Descriptors bit 3 work reliably)
// ============================================================================
export async function unzip(arrayBuffer) {
  const buf = new Uint8Array(arrayBuffer);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // Locate End of Central Directory (0x06054b50) scanning backwards
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('File không phải định dạng ZIP/XLSX hợp lệ (không tìm thấy EOCD).');
  }

  const cdEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const files = new Map();
  let ptr = cdOffset;

  for (let idx = 0; idx < cdEntries; idx++) {
    if (ptr + 46 > buf.length || view.getUint32(ptr, true) !== 0x02014b50) {
      break;
    }
    const method = view.getUint16(ptr + 10, true);
    const compressedSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);

    const nameBytes = buf.subarray(ptr + 46, ptr + 46 + nameLen);
    const name = textDecoder.decode(nameBytes);
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;

    if (localHeaderOffset + 30 > buf.length || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      continue;
    }
    const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lhExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) {
      files.set(name, new Uint8Array(compData));
    } else if (method === 8) {
      const inflated = await inflateRaw(compData);
      files.set(name, inflated);
    } else {
      throw new Error(`Phương thức nén ZIP không được hỗ trợ (method=${method}) cho ${name}`);
    }
  }

  return files;
}

// ============================================================================
// ZIP WRITER
// ============================================================================
export async function createZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const rawBytes =
      typeof entry.data === 'string' ? textEncoder.encode(entry.data) : entry.data;
    const crc = crc32(rawBytes);
    const { method, data: compBytes } = await deflateRaw(rawBytes);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compBytes.length, true);
    lv.setUint32(22, rawBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    localParts.push(lfh, compBytes);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compBytes.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    cdParts.push(cdh);
    offset += lfh.length + compBytes.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const p of cdParts) cdSize += p.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, 0, true);

  const totalLen = cdOffset + cdSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of cdParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

// ============================================================================
// CELL REFERENCE HELPERS
// ============================================================================
export function colIndexToLetters(col1Based) {
  let n = col1Based;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function lettersToColIndex(letters) {
  let n = 0;
  const up = letters.toUpperCase();
  for (let i = 0; i < up.length; i++) {
    n = n * 26 + (up.charCodeAt(i) - 64);
  }
  return n;
}

export function parseCellRef(ref) {
  const m = String(ref).match(/^([A-Za-z]+)(\d+)$/);
  if (!m) return null;
  return {
    col: lettersToColIndex(m[1]),
    row: parseInt(m[2], 10),
  };
}

export function parseRangeRef(rangeStr) {
  const [a, b] = String(rangeStr).split(':');
  const start = parseCellRef(a);
  const end = parseCellRef(b || a);
  return { start, end };
}

export function excelSerialToDateStr(serial) {
  const num = Number(serial);
  if (!Number.isFinite(num) || num < 20000 || num > 80000) return String(serial ?? '');
  const ms = Date.UTC(1899, 11, 30) + Math.round(num) * 86400000;
  const d = new Date(ms);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

// ============================================================================
// XLSX READER
// ============================================================================
export async function readXlsx(arrayBuffer) {
  const files = await unzip(arrayBuffer);
  const parser = new DOMParser();

  const readXml = (path) => {
    const raw = files.get(path);
    if (!raw) return null;
    const str = textDecoder.decode(raw);
    return parser.parseFromString(str, 'application/xml');
  };

  const sharedStrings = [];
  const ssDoc = readXml('xl/sharedStrings.xml');
  if (ssDoc) {
    const sis = ssDoc.getElementsByTagName('si');
    for (let i = 0; i < sis.length; i++) {
      const ts = sis[i].getElementsByTagName('t');
      let txt = '';
      for (let j = 0; j < ts.length; j++) {
        txt += ts[j].textContent || '';
      }
      sharedStrings.push(txt);
    }
  }

  const relsDoc = readXml('xl/_rels/workbook.xml.rels');
  const relMap = new Map();
  if (relsDoc) {
    const rels = relsDoc.getElementsByTagName('Relationship');
    for (let i = 0; i < rels.length; i++) {
      const id = rels[i].getAttribute('Id');
      let target = rels[i].getAttribute('Target') || '';
      target = target.replace(/^\/+/, '');
      if (!target.startsWith('xl/')) target = 'xl/' + target;
      relMap.set(id, target);
    }
  }

  const wbDoc = readXml('xl/workbook.xml');
  if (!wbDoc) throw new Error('Không tìm thấy xl/workbook.xml trong file Excel.');
  const sheetEls = wbDoc.getElementsByTagName('sheet');
  const sheets = [];

  for (let i = 0; i < sheetEls.length; i++) {
    const sEl = sheetEls[i];
    const name = sEl.getAttribute('name') || `Sheet${i + 1}`;
    const rId =
      sEl.getAttribute('r:id') ||
      sEl.getAttributeNS(
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
        'id'
      );
    const target = relMap.get(rId);
    if (!target) continue;
    const sDoc = readXml(target);
    if (!sDoc) continue;

    const merges = [];
    const mergeEls = sDoc.getElementsByTagName('mergeCell');
    for (let m = 0; m < mergeEls.length; m++) {
      const ref = mergeEls[m].getAttribute('ref');
      if (ref) merges.push(ref);
    }

    const rowsMap = new Map();
    let maxRow = 0;
    let maxCol = 0;
    const rowEls = sDoc.getElementsByTagName('row');
    for (let r = 0; r < rowEls.length; r++) {
      const rowEl = rowEls[r];
      const fallbackRow = Number(rowEl.getAttribute('r') || 0);
      const cellEls = rowEl.getElementsByTagName('c');
      for (let c = 0; c < cellEls.length; c++) {
        const cEl = cellEls[c];
        const ref = cEl.getAttribute('r');
        const parsed = ref ? parseCellRef(ref) : null;
        const rowNum = parsed ? parsed.row : fallbackRow;
        const colNum = parsed ? parsed.col : c + 1;
        if (!rowNum) continue;

        const t = cEl.getAttribute('t') || '';
        let val = null;
        if (t === 's') {
          const vEl = cEl.getElementsByTagName('v')[0];
          if (vEl && vEl.textContent !== '') {
            val = sharedStrings[parseInt(vEl.textContent, 10)] ?? '';
          }
        } else if (t === 'inlineStr') {
          const ts = cEl.getElementsByTagName('t');
          let txt = '';
          for (let j = 0; j < ts.length; j++) txt += ts[j].textContent || '';
          val = txt;
        } else if (t === 'str' || t === 'b' || t === 'e') {
          const vEl = cEl.getElementsByTagName('v')[0];
          if (vEl) val = vEl.textContent;
        } else {
          const vEl = cEl.getElementsByTagName('v')[0];
          if (vEl && vEl.textContent !== '') {
            const num = Number(vEl.textContent);
            val = Number.isNaN(num) ? vEl.textContent : num;
          }
        }

        if (val !== null && val !== undefined && String(val) !== '') {
          if (!rowsMap.has(rowNum)) rowsMap.set(rowNum, new Map());
          rowsMap.get(rowNum).set(colNum, val);
          if (rowNum > maxRow) maxRow = rowNum;
          if (colNum > maxCol) maxCol = colNum;
        }
      }
    }

    sheets.push({ name, rowsMap, merges, maxRow, maxCol });
  }

  return { sheets };
}

export function buildMergedAccessor(sheet) {
  const mergedTopLeft = new Map();
  for (const m of sheet.merges || []) {
    const { start, end } = parseRangeRef(m);
    if (!start || !end) continue;
    const val = sheet.rowsMap.get(start.row)?.get(start.col);
    for (let r = start.row; r <= end.row; r++) {
      for (let c = start.col; c <= end.col; c++) {
        mergedTopLeft.set(`${r},${c}`, {
          r0: start.row,
          c0: start.col,
          r1: end.row,
          c1: end.col,
          val,
        });
      }
    }
  }
  return {
    getRaw(r, c) {
      return sheet.rowsMap.get(r)?.get(c) ?? '';
    },
    getMerged(r, c) {
      const raw = sheet.rowsMap.get(r)?.get(c);
      if (raw !== undefined && raw !== null && String(raw) !== '') return raw;
      const m = mergedTopLeft.get(`${r},${c}`);
      return m && m.val !== undefined && m.val !== null ? m.val : '';
    },
    getMergeInfo(r, c) {
      return mergedTopLeft.get(`${r},${c}`) || null;
    },
  };
}

// ============================================================================
// XML ESCAPING & SHEET NAME SANITIZER
// ============================================================================
function escapeXml(val) {
  const clean = String(val).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  return clean
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function sanitizeSheetName(raw, usedSet) {
  let name = String(raw || 'Sheet')
    .replace(/[\[\]:*?/\\]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) name = 'Sheet';
  if (name.length > 31) name = name.slice(0, 31).trim();
  let candidate = name;
  let n = 2;
  while (usedSet.has(candidate.toUpperCase())) {
    const suffix = ` (${n})`;
    candidate = name.slice(0, 31 - suffix.length) + suffix;
    n++;
  }
  usedSet.add(candidate.toUpperCase());
  return candidate;
}

// ============================================================================
// STYLED XLSX WRITER
// ============================================================================
const STYLE_DEFINITIONS = (() => {
  const fontsXml = `
    <font><sz val="11"/><name val="Times New Roman"/></font>
    <font><b/><sz val="11"/><name val="Times New Roman"/></font>
    <font><i/><sz val="11"/><name val="Times New Roman"/></font>
    <font><sz val="12"/><name val="Times New Roman"/></font>
    <font><b/><sz val="12"/><name val="Times New Roman"/></font>
    <font><b/><sz val="13"/><name val="Times New Roman"/></font>
    <font><b/><sz val="14"/><name val="Times New Roman"/></font>
    <font><i/><sz val="10"/><name val="Times New Roman"/></font>
    <font><b/><sz val="11"/><color rgb="FF991B1B"/><name val="Times New Roman"/></font>
  `;

  const fillsXml = `
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEAF1F8"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF5F7FA"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/></patternFill></fill>
  `;

  const bordersXml = `
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color auto="1"/></left>
      <right style="thin"><color auto="1"/></right>
      <top style="thin"><color auto="1"/></top>
      <bottom style="thin"><color auto="1"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color auto="1"/></left>
      <right style="thin"><color auto="1"/></right>
      <top style="thin"><color auto="1"/></top>
      <bottom style="medium"><color auto="1"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left/><right/><top/>
      <bottom style="thin"><color auto="1"/></bottom>
      <diagonal/>
    </border>
  `;

  const xfs = [
    { font: 0, fill: 0, border: 0, h: 'left', v: 'center', wrap: 0 }, // 0 default
    { font: 1, fill: 0, border: 0, h: 'center', v: 'center', wrap: 1 }, // 1 quocHieu
    { font: 4, fill: 0, border: 0, h: 'center', v: 'center', wrap: 1 }, // 2 tieuNgu
    { font: 0, fill: 0, border: 0, h: 'center', v: 'center', wrap: 1 }, // 3 orgName
    { font: 6, fill: 0, border: 0, h: 'center', v: 'center', wrap: 1 }, // 4 title
    { font: 4, fill: 0, border: 0, h: 'center', v: 'center', wrap: 1 }, // 5 subtitle
    { font: 2, fill: 0, border: 0, h: 'center', v: 'center', wrap: 1 }, // 6 meta
    { font: 1, fill: 0, border: 0, h: 'left', v: 'center', wrap: 1 }, // 7 metaLeft
    { font: 1, fill: 0, border: 0, h: 'right', v: 'center', wrap: 1 }, // 8 metaRight
    { font: 1, fill: 2, border: 1, h: 'center', v: 'center', wrap: 1 }, // 9 th
    { font: 0, fill: 0, border: 1, h: 'center', v: 'center', wrap: 1 }, // 10 tdCenter
    { font: 0, fill: 0, border: 1, h: 'left', v: 'center', wrap: 1 }, // 11 tdLeft
    { font: 0, fill: 0, border: 1, h: 'right', v: 'center', wrap: 1 }, // 12 tdRight
    { font: 1, fill: 0, border: 1, h: 'center', v: 'center', wrap: 1 }, // 13 tdBoldCenter
    { font: 1, fill: 0, border: 1, h: 'left', v: 'center', wrap: 1 }, // 14 tdBoldLeft
    { font: 1, fill: 4, border: 1, h: 'center', v: 'center', wrap: 1 }, // 15 tdBanner
    { font: 1, fill: 3, border: 1, h: 'center', v: 'center', wrap: 1 }, // 16 totalLabel
    { font: 1, fill: 3, border: 1, h: 'center', v: 'center', wrap: 1 }, // 17 totalNum
    { font: 1, fill: 0, border: 0, h: 'center', v: 'center', wrap: 1 }, // 18 signTitle
    { font: 2, fill: 0, border: 0, h: 'left', v: 'center', wrap: 1 }, // 19 note
    { font: 0, fill: 0, border: 1, h: 'center', v: 'center', wrap: 0 }, // 20 tdSmallCenter
    { font: 0, fill: 3, border: 1, h: 'left', v: 'center', wrap: 1 }, // 21 tdSubtleLeft
    { font: 8, fill: 4, border: 1, h: 'center', v: 'center', wrap: 1 }, // 22 tdWarn
  ];

  const STYLE_INDEX = {
    default: 0,
    quocHieu: 1,
    tieuNgu: 2,
    orgName: 3,
    title: 4,
    subtitle: 5,
    meta: 6,
    metaLeft: 7,
    metaRight: 8,
    th: 9,
    tdCenter: 10,
    tdLeft: 11,
    tdRight: 12,
    tdBoldCenter: 13,
    tdBoldLeft: 14,
    tdBanner: 15,
    totalLabel: 16,
    totalNum: 17,
    signTitle: 18,
    note: 19,
    tdSmallCenter: 20,
    tdSubtleLeft: 21,
    tdWarn: 22,
  };

  const xfsXml = xfs
    .map(
      (x) =>
        `<xf numFmtId="0" fontId="${x.font}" fillId="${x.fill}" borderId="${x.border}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${x.h}" vertical="${x.v}" wrapText="${x.wrap}"/></xf>`
    )
    .join('');

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="9">${fontsXml}</fonts>
  <fills count="5">${fillsXml}</fills>
  <borders count="4">${bordersXml}</borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="${xfs.length}">${xfsXml}</cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

  return { STYLE_INDEX, stylesXml };
})();

export async function writeStyledXlsx(workbookSpec) {
  const { STYLE_INDEX, stylesXml } = STYLE_DEFINITIONS;
  const sharedStrings = [];
  const ssMap = new Map();

  const internString = (str) => {
    const s = String(str);
    if (ssMap.has(s)) return ssMap.get(s);
    const idx = sharedStrings.length;
    sharedStrings.push(s);
    ssMap.set(s, idx);
    return idx;
  };

  const usedNames = new Set();
  const sheetsData = (workbookSpec.sheets || []).map((sh, idx) => ({
    ...sh,
    safeName: sanitizeSheetName(sh.name, usedNames),
    idx,
  }));

  const zipEntries = [];

  const sheetOverrides = sheetsData
    .map(
      (sh) =>
        `<Override PartName="/xl/worksheets/sheet${sh.idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join('');

  zipEntries.push({
    name: '[Content_Types].xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  ${sheetOverrides}
</Types>`,
  });

  zipEntries.push({
    name: '_rels/.rels',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
  });

  const wbRels = sheetsData
    .map(
      (sh) =>
        `<Relationship Id="rId${sh.idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sh.idx + 1}.xml"/>`
    )
    .join('');
  const stylesRelId = `rId${sheetsData.length + 1}`;
  const ssRelId = `rId${sheetsData.length + 2}`;

  zipEntries.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${wbRels}
  <Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="${ssRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`,
  });

  const definedNames = [];
  for (const sh of sheetsData) {
    if (sh.printTitles) {
      const escapedSheet = sh.safeName.replace(/'/g, "''");
      definedNames.push(
        `<definedName name="_xlnm.Print_Titles" localSheetId="${sh.idx}">&apos;${escapeXml(escapedSheet)}&apos;!${escapeXml(sh.printTitles)}</definedName>`
      );
    }

    const colsXml = (sh.cols || [])
      .map(
        (col, cIdx) =>
          `<col min="${cIdx + 1}" max="${cIdx + 1}" width="${col.width || 12}" customWidth="1"/>`
      )
      .join('');

    const rowsXml = (sh.rows || [])
      .map((rowObj, rIdx) => {
        const rNum = rowObj.rowNum || rIdx + 1;
        const htAttr = rowObj.height ? ` ht="${rowObj.height}" customHeight="1"` : '';
        const colKeys = Object.keys(rowObj.cells || {})
          .map(Number)
          .sort((a, b) => a - b);

        const cellsXml = colKeys
          .map((colNum) => {
            const cell = rowObj.cells[colNum];
            if (!cell) return '';
            const ref = `${colIndexToLetters(colNum)}${rNum}`;
            const styleId = STYLE_INDEX[cell.s || 'default'] ?? 0;
            const hasFormula = typeof cell.f === 'string' && cell.f.length > 0;
            const fXml = hasFormula ? `<f>${escapeXml(cell.f)}</f>` : '';

            if (hasFormula) {
              if (typeof cell.v === 'number') {
                return `<c r="${ref}" s="${styleId}">${fXml}<v>${cell.v}</v></c>`;
              }
              return `<c r="${ref}" s="${styleId}">${fXml}</c>`;
            }

            if (cell.v === null || cell.v === undefined || cell.v === '') {
              return `<c r="${ref}" s="${styleId}"/>`;
            }

            if (typeof cell.v === 'number' && Number.isFinite(cell.v)) {
              return `<c r="${ref}" s="${styleId}"><v>${cell.v}</v></c>`;
            }

            const ssIdx = internString(cell.v);
            return `<c r="${ref}" t="s" s="${styleId}"><v>${ssIdx}</v></c>`;
          })
          .join('');

        return `<row r="${rNum}"${htAttr}>${cellsXml}</row>`;
      })
      .join('');

    const mergesList = sh.merges || [];
    const mergesXml =
      mergesList.length > 0
        ? `<mergeCells count="${mergesList.length}">${mergesList
            .map((m) => `<mergeCell ref="${escapeXml(m)}"/>`)
            .join('')}</mergeCells>`
        : '';

    const ps = sh.pageSetup || {};
    const orientation = ps.orientation === 'landscape' ? 'landscape' : 'portrait';
    const fitW = ps.fitToWidth ?? 1;
    const fitH = ps.fitToHeight ?? 0;
    const m = ps.margins || { left: 0.35, right: 0.35, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 };

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
  <sheetViews><sheetView workbookViewId="0"/></sheetViews>
  <sheetFormatPr defaultRowHeight="18"/>
  ${colsXml ? `<cols>${colsXml}</cols>` : ''}
  <sheetData>${rowsXml}</sheetData>
  ${mergesXml}
  <printOptions horizontalCentered="1"/>
  <pageMargins left="${m.left}" right="${m.right}" top="${m.top}" bottom="${m.bottom}" header="${m.header}" footer="${m.footer}"/>
  <pageSetup paperSize="9" orientation="${orientation}" fitToWidth="${fitW}" fitToHeight="${fitH}"/>
</worksheet>`;

    zipEntries.push({
      name: `xl/worksheets/sheet${sh.idx + 1}.xml`,
      data: sheetXml,
    });
  }

  const sheetsXml = sheetsData
    .map(
      (sh) =>
        `<sheet name="${escapeXml(sh.safeName)}" sheetId="${sh.idx + 1}" r:id="rId${sh.idx + 1}"/>`
    )
    .join('');

  const definedNamesXml =
    definedNames.length > 0 ? `<definedNames>${definedNames.join('')}</definedNames>` : '';

  zipEntries.push({
    name: 'xl/workbook.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="14000"/></bookViews>
  <sheets>${sheetsXml}</sheets>
  ${definedNamesXml}
</workbook>`,
  });

  zipEntries.push({
    name: 'xl/styles.xml',
    data: stylesXml,
  });

  const ssItemsXml = sharedStrings
    .map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`)
    .join('');

  zipEntries.push({
    name: 'xl/sharedStrings.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">${ssItemsXml}</sst>`,
  });

  return createZip(zipEntries);
}
