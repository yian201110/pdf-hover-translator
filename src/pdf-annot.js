/**
 * Read, embed and remove text markup annotations in a PDF binary (portable across readers).
 */
let PDFDocument, PDFName, PDFArray, PDFString, PDFDict, PDFHexString, PDFRef;

function ensurePdfLib() {
  if (PDFDocument) return;
  ({PDFDocument, PDFName, PDFArray, PDFString, PDFDict, PDFHexString, PDFRef} = require('./vendor/pdf-lib'));
}

function hexToRgb01(hex) {
  const m = String(hex || '').trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return [1, 0.75, 0.2];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function underlineFraction(value) {
  if (Number.isFinite(value) && value >= 0 && value <= 1) return value;
}

function writeUnderlinePlacement(annot, context, boxes) {
  const placement = PDFName.of('PDFHoverUnderline');
  if (boxes.some(box => box.underline !== undefined)) {
    annot.set(placement, context.obj(boxes.map(box => box.underline ?? -1)));
  } else {
    annot.delete(placement);
  }
}

function writeMarkupFinish(annot, context, {smoothHighlight, smoothLines}) {
  if (smoothHighlight) annot.set(PDFName.of('PDFHoverSmoothHighlight'), context.obj(true));
  if (smoothLines) annot.set(PDFName.of('PDFHoverSmoothLines'), context.obj(true));
}

/** CSS %-of-page rects (origin top-left) → PDF user-space boxes (origin bottom-left). */
function pctRectsToPdf(rectsPct, page) {
  const crop = page.getCropBox();
  const rotation = ((page.getRotation().angle % 360) + 360) % 360;
  const convert = (u, v) => {
    let x, y;
    if (rotation === 90) { x = v; y = u; }
    else if (rotation === 180) { x = 1 - u; y = v; }
    else if (rotation === 270) { x = 1 - v; y = 1 - u; }
    else { x = u; y = 1 - v; }
    return [crop.x + x * crop.width, crop.y + y * crop.height];
  };
  return (rectsPct || []).filter(r => [r.left, r.top, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0).map(rect => {
    const left = rect.left / 100, right = (rect.left + rect.width) / 100;
    const top = rect.top / 100, bottom = (rect.top + rect.height) / 100;
    const points = [convert(left, top), convert(right, top), convert(left, bottom), convert(right, bottom)];
    return {x1: Math.min(...points.map(p => p[0])), y1: Math.min(...points.map(p => p[1])),
      x2: Math.max(...points.map(p => p[0])), y2: Math.max(...points.map(p => p[1])), points,
      underline: underlineFraction(rect.underline)};
  });
}

const MARK_SUBTYPES = {
  highlight: 'Highlight',
  underline: 'Underline',
  squiggly: 'Squiggly',
  strikeout: 'StrikeOut',
};

function markupStyle(annot) {
  const subtype = annot.lookup(PDFName.of('Subtype'));
  if (!(subtype instanceof PDFName)) return;
  return Object.keys(MARK_SUBTYPES).find(key => `/${MARK_SUBTYPES[key]}` === subtype.asString());
}

function foreignMarkupId(ref, pageIndex) {
  // The annotation's indirect object number survives changes to the mark and storage order.
  return ref instanceof PDFRef ? `pdf-text-markup:${pageIndex}:${ref.objectNumber}:${ref.generationNumber}` : '';
}

function pdfPointToPct(x, y, crop, rotation) {
  const u = (x - crop.x) / crop.width;
  const v = (y - crop.y) / crop.height;
  if (rotation === 90) return [v * 100, u * 100];
  if (rotation === 180) return [(1 - u) * 100, v * 100];
  if (rotation === 270) return [(1 - v) * 100, (1 - u) * 100];
  return [u * 100, (1 - v) * 100];
}

function textOf(value) {
  return value?.decodeText?.() || '';
}

function noteSuffix(note, hasContents) {
  return `${hasContents ? '\n---\n' : ''}笔记：${note}`;
}

function markupRects(annot, crop, rotation) {
  const rects = [];
  const readBox = (points, underline) => {
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    const left = Math.min(...xs), top = Math.min(...ys);
    const width = Math.max(...xs) - left, height = Math.max(...ys) - top;
    if (width > 0 && height > 0) {
      const box = {left, top, width, height};
      if (underline !== undefined) box.underline = underline;
      rects.push(box);
    }
  };
  const quads = annot.lookup(PDFName.of('QuadPoints'));
  const placement = annot.lookup(PDFName.of('PDFHoverUnderline'));
  if (quads instanceof PDFArray) {
    for (let j = 0; j + 7 < quads.size(); j += 8) {
      const coords = Array.from({length: 8}, (_, k) => quads.lookup(j + k)?.asNumber?.());
      if (!coords.every(Number.isFinite)) continue;
      const value = placement instanceof PDFArray ? placement.lookup(j / 8)?.asNumber?.() : undefined;
      readBox([0, 2, 4, 6].map(k => pdfPointToPct(coords[k], coords[k + 1], crop, rotation)), underlineFraction(value));
    }
  }
  const rect = annot.lookup(PDFName.of('Rect'));
  if (!rects.length && rect instanceof PDFArray && rect.size() === 4) {
    const [x1, y1, x2, y2] = Array.from({length: 4}, (_, k) => rect.lookup(k)?.asNumber?.());
    if ([x1, y1, x2, y2].every(Number.isFinite)) {
      readBox([pdfPointToPct(x1, y1, crop, rotation), pdfPointToPct(x2, y2, crop, rotation)]);
    }
  }
  return rects;
}

function markupColor(annot) {
  const values = annot.lookup(PDFName.of('C'));
  if (!(values instanceof PDFArray)) return;
  const channels = Array.from({length: values.size()}, (_, index) => values.lookup(index)?.asNumber?.());
  if (!channels.every(Number.isFinite)) return;
  let rgb;
  if (channels.length === 1) rgb = [channels[0], channels[0], channels[0]];
  if (channels.length === 3) rgb = channels;
  if (channels.length === 4) rgb = channels.slice(0, 3).map(value => 1 - Math.min(1, value + channels[3]));
  return rgb && '#' + rgb.map(value =>
    Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, '0')).join('');
}

async function readTextMarkup(bytes) {
  ensurePdfLib();
  const pdfDoc = await PDFDocument.load(bytes, {ignoreEncryption: true, updateMetadata: false});
  const marks = [];
  for (const [pageIndex, page] of pdfDoc.getPages().entries()) {
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;
    const crop = page.getCropBox();
    const rotation = ((page.getRotation().angle % 360) + 360) % 360;
    for (let i = 0; i < annots.size(); i++) {
      const annot = annots.lookup(i);
      if (!(annot instanceof PDFDict)) continue;
      const style = markupStyle(annot);
      if (!style) continue;
      const nm = nmOf(annot);
      const foreign = !nm.startsWith('pdf-hover-');
      const id = foreign ? foreignMarkupId(annots.get(i), pageIndex) : nm;
      if (!id) continue;
      const rects = markupRects(annot, crop, rotation);
      if (!rects.length) continue;
      const color = markupColor(annot);
      if (foreign) {
        const note = textOf(annot.lookup(PDFName.of('Contents')));
        marks.push({id, page: pageIndex + 1, style, rects, color, embedded: true, foreign, note});
        continue;
      }
      const note = textOf(annot.lookup(PDFName.of('PDFHoverNote')));
      let contents = textOf(annot.lookup(PDFName.of('Contents')));
      if (note && contents === noteSuffix(note, false)) contents = '';
      else if (note && contents.endsWith(noteSuffix(note, true))) contents = contents.slice(0, -noteSuffix(note, true).length);
      const mark = {id, page: pageIndex + 1, style, rects, color, embedded: true, contents, note};
      if (annot.lookup(PDFName.of('PDFHoverSmoothHighlight'))?.asBoolean?.() === true) mark.smoothHighlight = true;
      if (annot.lookup(PDFName.of('PDFHoverSmoothLines'))?.asBoolean?.() === true) mark.smoothLines = true;
      marks.push(mark);
    }
  }
  return marks;
}

async function readPluginMarkup(bytes) {
  return (await readTextMarkup(bytes)).filter(mark => !mark.foreign);
}

function lineAppearance(points, subtype, underline = 1, smoothLines = false) {
  const [topLeft, topRight, bottomLeft, bottomRight] = points;
  if (subtype === 'StrikeOut') {
    const center = (a, b) => a.map((n, i) => (n + b[i]) / 2);
    return `${center(topLeft, bottomLeft).join(' ')} m ${center(topRight, bottomRight).join(' ')} l S`;
  }
  const interpolate = (top, bottom) => top.map((coord, i) => coord + (bottom[i] - coord) * underline);
  const left = interpolate(topLeft, bottomLeft);
  const right = interpolate(topRight, bottomRight);
  if (subtype === 'Underline') return `${left.join(' ')} m ${right.join(' ')} l S`;

  const dx = right[0] - left[0], dy = right[1] - left[1];
  const length = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.round(length / (smoothLines ? 5.2 : 4.5))) * 2;
  // The PDF frame points upward, the supplementary SVG frame downward.
  const amplitude = smoothLines ? -0.65 : 0.9;
  const point = (fraction, offset = 0) => [
    left[0] + dx * fraction - dy / length * offset,
    left[1] + dy * fraction + dx / length * offset,
  ].map(n => n.toFixed(3)).join(' ');
  const path = [`${point(0)} m`];
  for (let i = 0; i < steps; i++) {
    const bend = i % 2 ? -amplitude : amplitude;
    path.push(`${point((i + 1/3) / steps, bend)} ${point((i + 2/3) / steps, bend)} ${point((i + 1) / steps)} c`);
  }
  path.push('S');
  return path.join('\n');
}

function nmOf(annot) {
  try {
    const nm = annot.lookup?.(PDFName.of('NM'));
    if (!nm) return '';
    if (typeof nm.decodeText === 'function') return nm.decodeText();
    if (typeof nm.asString === 'function') return nm.asString();
    return String(nm);
  } catch {
    return '';
  }
}

function roundedHighlightPath(box) {
  const {x1, y1, x2, y2, points} = box;
  // The points retain text direction even for a PDF page whose intrinsic rotation is 90°.
  const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const radius = Math.min(distance(points[0], points[2]) * 0.12, distance(points[0], points[1]) / 4);
  const control = radius * 0.5522847498;
  const path = (operator, ...coords) => `${coords.map(value => value.toFixed(5)).join(' ')} ${operator}`;
  return [
    path('m', x1 + radius, y1),
    path('l', x2 - radius, y1),
    path('c', x2 - radius + control, y1, x2, y1 + radius - control, x2, y1 + radius),
    path('l', x2, y2 - radius),
    path('c', x2, y2 - radius + control, x2 - radius + control, y2, x2 - radius, y2),
    path('l', x1 + radius, y2),
    path('c', x1 + radius - control, y2, x1, y2 - radius + control, x1, y2 - radius),
    path('l', x1, y1 + radius),
    path('c', x1, y1 + radius - control, x1 + radius - control, y1, x1 + radius, y1),
    'h',
  ].join('\n');
}

function setMarkupAppearance(annot, context, boxes, subtype, color, {smoothHighlight = false, smoothLines = false} = {}) {
  // An explicit appearance prevents readers from substituting their default annotation color.
  const rgb = (Array.isArray(color) ? color : hexToRgb01(color)).map(n => Number(n.toFixed(5))).join(' ');
  const operations = ['q', '/GS0 gs'];
  if (subtype !== 'Highlight') {
    const strokeWidth = smoothLines ? (subtype === 'Squiggly' ? 0.85 : 0.95) : (subtype === 'Squiggly' ? 1 : 1.5);
    operations.push(`${rgb} RG`, `${strokeWidth} w`);
    if (smoothLines) operations.push('1 J', '1 j');
    for (const b of boxes) operations.push(lineAppearance(b.points, subtype, b.underline, smoothLines));
  } else {
    operations.push(`${rgb} rg`);
    // Fill one nonzero-winding path so overlapping rectangles receive the same opacity.
    for (const b of boxes) operations.push(smoothHighlight
      ? roundedHighlightPath(b) : `${b.x1} ${b.y1} ${b.x2-b.x1} ${b.y2-b.y1} re`);
    operations.push('f');
  }
  operations.push('Q');
  const padding = subtype === 'Squiggly' ? 1.5 : 1;
  const bounds = [
    Math.min(...boxes.map(box => box.x1)) - padding,
    Math.min(...boxes.map(box => box.y1)) - padding,
    Math.max(...boxes.map(box => box.x2)) + padding,
    Math.max(...boxes.map(box => box.y2)) + padding,
  ];
  const appearance = context.flateStream(operations.join('\n'), {
    Type: 'XObject', Subtype: 'Form', FormType: 1,
    BBox: bounds,
    Resources: {ExtGState: {GS0: {Type: 'ExtGState', CA: 1, ca: subtype === 'Highlight' ? 0.35 : 1, BM: 'Multiply'}}},
  });
  annot.set(PDFName.of('Rect'), context.obj(bounds));
  annot.set(PDFName.of('AP'), context.obj({N: context.register(appearance)}));
}

async function updateForeignMarkup(bytes, mark, changes) {
  ensurePdfLib();
  const pdfDoc = await PDFDocument.load(bytes, {updateMetadata: false});
  const pageIndex = mark.page - 1;
  const page = pdfDoc.getPages()[pageIndex];
  const annots = page?.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  for (let i = 0; i < (annots?.size() ?? 0); i++) {
    if (foreignMarkupId(annots.get(i), pageIndex) !== mark.id) continue;
    const annot = annots.lookup(i);
    const oldStyle = annot instanceof PDFDict && markupStyle(annot);
    if (!oldStyle || nmOf(annot).startsWith('pdf-hover-')) break;
    const style = changes.style || oldStyle;
    const color = changes.color || markupColor(annot);
    const note = changes.note ?? textOf(annot.lookup(PDFName.of('Contents')));
    const crop = page.getCropBox();
    const rotation = ((page.getRotation().angle % 360) + 360) % 360;
    const rects = markupRects(annot, crop, rotation);
    if (changes.style || changes.color) {
      const boxes = pctRectsToPdf(rects, page);
      if (!boxes.length) throw new Error('无效的标记区域');
      const subtype = MARK_SUBTYPES[style];
      annot.set(PDFName.of('Subtype'), PDFName.of(subtype));
      if (changes.color) annot.set(PDFName.of('C'), pdfDoc.context.obj(hexToRgb01(color)));
      if (!(annot.lookup(PDFName.of('QuadPoints')) instanceof PDFArray)) {
        annot.set(PDFName.of('QuadPoints'), pdfDoc.context.obj(boxes.flatMap(box => box.points.flat())));
      }
      setMarkupAppearance(annot, pdfDoc.context, boxes, subtype, color);
    }
    if (changes.note !== undefined) {
      annot.set(PDFName.of('Contents'), PDFHexString.fromText(note));
      annot.delete(PDFName.of('RC'));
    }
    annot.set(PDFName.of('M'), PDFString.fromDate(new Date()));
    const saved = await pdfDoc.save({useObjectStreams: false, addDefaultPage: false});
    return {bytes: saved, mark: {...mark, style, color, rects, note}};
  }
  throw new Error('此标记已从 PDF 删除');
}

/**
 * @param {Uint8Array} bytes
 * @param {{ pageIndex:number, rects:Array, color:string, style:string, id:string, contents?:string, note?:string }} mark
 * @returns {Promise<Uint8Array>}
 */
async function embedMarkup(bytes, mark, {reportReplacement = false} = {}) {
  ensurePdfLib();
  const pdfDoc = await PDFDocument.load(bytes, {updateMetadata: false});
  const pages = pdfDoc.getPages();
  const page = pages[mark.pageIndex];
  if (!page) throw new Error(`PDF 第 ${mark.pageIndex + 1} 页不存在`);

  const boxes = pctRectsToPdf(mark.rects, page);
  if (!boxes.length) throw new Error('无效的标记区域');

  const minX = Math.min(...boxes.map(b => b.x1));
  const minY = Math.min(...boxes.map(b => b.y1));
  const maxX = Math.max(...boxes.map(b => b.x2));
  const maxY = Math.max(...boxes.map(b => b.y2));

  const quads = [];
  for (const b of boxes) {
    quads.push(...b.points.flat());
  }

  const subtype = mark.style === 'sticky' ? 'Text' : (MARK_SUBTYPES[mark.style] || 'Highlight');
  const context = pdfDoc.context;
  const contents = (mark.contents || '') + (mark.note ? noteSuffix(mark.note, Boolean(mark.contents)) : '');
  const annotDict = context.obj({
    Type: 'Annot',
    Subtype: subtype,
    Rect: [minX, minY, maxX, maxY],
    QuadPoints: quads,
    C: hexToRgb01(mark.color),
    CA: subtype === 'Highlight' ? 0.45 : 1,
    Contents: PDFHexString.fromText(contents),
    NM: PDFString.of(mark.id),
    F: 4,
    T: PDFHexString.fromText('PDF 悬停对照翻译'),
    Subj: PDFString.of(subtype),
  });
  if (mark.note) annotDict.set(PDFName.of('PDFHoverNote'), PDFHexString.fromText(mark.note));
  if (subtype === 'Text') {
    const first = boxes[0];
    let rect = [first.x1, first.y2 - 20, first.x1 + 20, first.y2];
    if (Number.isFinite(mark.position?.left) && Number.isFinite(mark.position?.top)) {
      const crop = page.getCropBox();
      const rotated = Math.abs(page.getRotation().angle % 180) === 90;
      const width = rotated ? crop.height : crop.width, height = rotated ? crop.width : crop.height;
      // The native comment icon follows the custom sticker's top-left corner, including crop/rotation.
      const box = pctRectsToPdf([{
        left: Math.max(0, Math.min(100 - 2000 / width, mark.position.left)),
        top: Math.max(0, Math.min(100 - 2000 / height, mark.position.top)),
        width: 2000 / width, height: 2000 / height,
      }], page)[0];
      rect = [box.x1, box.y1, box.x2, box.y2];
    }
    annotDict.set(PDFName.of('Rect'), context.obj(rect));
    annotDict.delete(PDFName.of('QuadPoints'));
    annotDict.set(PDFName.of('Name'), PDFName.of('Comment'));
    annotDict.set(PDFName.of('Open'), context.obj(false));
    annotDict.set(PDFName.of('Subj'), PDFHexString.fromText('译文贴纸与笔记'));
  } else {
    writeUnderlinePlacement(annotDict, context, boxes);
    const finish = {smoothHighlight: mark.smoothHighlight === true, smoothLines: mark.smoothLines === true};
    writeMarkupFinish(annotDict, context, finish);
    setMarkupAppearance(annotDict, context, boxes, subtype, mark.color, finish);
  }
  const annotRef = context.register(annotDict);

  const annotsKey = PDFName.of('Annots');
  let annots = page.node.lookupMaybe(annotsKey, PDFArray);
  if (!annots) {
    annots = context.obj([]);
    page.node.set(annotsKey, annots);
  }
  // Editing a note replaces its own annotation and preserves all unrelated annotations.
  let replaced = false;
  for (let i = annots.size() - 1; i >= 0; i--) {
    const previous = annots.lookup(i);
    if (!(previous instanceof PDFDict) || nmOf(previous) !== mark.id) continue;
    annots.remove(i);
    replaced = true;
  }
  if (mark.requireExisting && !replaced) throw new Error('此标记已从 PDF 删除');
  annots.push(annotRef);

  const saved = await pdfDoc.save({useObjectStreams: false, addDefaultPage: false});
  const result = saved instanceof Uint8Array ? saved : new Uint8Array(saved);
  return reportReplacement ? {bytes: result, replaced} : result;
}

/**
 * @param {Uint8Array} bytes
 * @param {string[]} ids
 * @returns {Promise<{bytes:Uint8Array, removed:number}>}
 */
async function removeMarkupByIds(bytes, ids) {
  ensurePdfLib();
  const want = new Set((ids || []).filter(Boolean));
  if (!want.size) return {bytes, removed: 0};

  const pdfDoc = await PDFDocument.load(bytes, {updateMetadata: false});
  let removed = 0;

  for (const [pageIndex, page] of pdfDoc.getPages().entries()) {
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;
    const popupParents = new Set();
    for (let i = annots.size() - 1; i >= 0; i--) {
      const ref = annots.get(i);
      const annot = annots.lookup(i);
      if (!(annot instanceof PDFDict)) continue;
      const nm = nmOf(annot);
      const id = nm.startsWith('pdf-hover-') ? nm : (markupStyle(annot) && foreignMarkupId(ref, pageIndex));
      if (want.has(id)) {
        annots.remove(i);
        if (ref instanceof PDFRef) popupParents.add(ref);
        removed++;
      }
    }
    if (!popupParents.size) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const annot = annots.lookup(i);
      if (annot instanceof PDFDict && annot.lookup(PDFName.of('Subtype'))?.asString?.() === '/Popup'
        && popupParents.has(annot.get(PDFName.of('Parent')))) annots.remove(i);
    }
  }

  if (!removed) return {bytes, removed};
  const saved = await pdfDoc.save({useObjectStreams: false, addDefaultPage: false});
  return {
    bytes: saved instanceof Uint8Array ? saved : new Uint8Array(saved),
    removed,
  };
}

module.exports = {embedMarkup, readPluginMarkup, readTextMarkup, updateForeignMarkup, removeMarkupByIds};
