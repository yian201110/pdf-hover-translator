const {Plugin, PluginSettingTab, Setting, Notice, TFile, Modal, ItemView, setIcon} = require('obsidian');
const {embedMarkup, readTextMarkup, removeMarkupByIds, updateForeignMarkup} = require('./pdf-annot');

const EXTERNAL_VIEW_TYPE = 'pdf-hover-translator-popout';

// Work from PDF coordinates instead of the rendered text layer: PDF++ and
// language extensions can inject extra spans into that layer.
function paragraphsFromItems(items, viewport) {
  const lines = [];
  for (const item of items) {
    if (!item.str?.trim() || !item.transform || !item.width) continue;
    const p = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
    const h = Math.max(3, item.height || Math.hypot(item.transform[2], item.transform[3]));
    const piece = {text: item.str, x: p[0], y: p[1] - h * .85, w: Math.abs(item.width), h, base: p[1]};
    let line = lines.find(l => Math.abs(l.base - piece.base) < Math.max(1.5, h * .2)
      && piece.x >= l.x - 2 && piece.x - (l.x + l.w) < Math.max(6, h * .85));
    if (!line) { lines.push({...piece}); continue; }
    const gap = piece.x - (line.x + line.w);
    line.text += (gap > h * .12 && !/\s$/.test(line.text) && !/^\s/.test(piece.text) ? ' ' : '') + piece.text;
    line.w = Math.max(line.x + line.w, piece.x + piece.w) - line.x;
    line.h = Math.max(line.h, h); line.y = Math.min(line.y, piece.y);
  }
  lines.sort((a, b) => a.base - b.base || a.x - b.x);
  const blocks = [];
  for (const line of lines) {
    let best = null, bestGap = Infinity;
    for (const b of blocks) {
      const last = b.lines[b.lines.length - 1], gap = line.base - last.base;
      const overlap = Math.min(line.x + line.w, b.x + b.w) - Math.max(line.x, b.x);
      if (gap < line.h * .55 || gap > Math.max(line.h, last.h) * 1.65) continue;
      if (Math.abs(line.h - last.h) > Math.max(1.8, line.h * .23)) continue;
      if (overlap < Math.min(line.w, b.w) * .5) continue;
      if (line.x - b.x > line.h * .65 && b.lines.length > 1 && !/-$/.test(last.text.trim())) continue;
      if (last.w < b.w * .72 && /[.!?:。；]$/.test(last.text.trim())) continue;
      if (gap < bestGap) { best = b; bestGap = gap; }
    }
    if (!best) { blocks.push({x: line.x, y: line.y, w: line.w, h: line.h, lines: [line]}); continue; }
    best.lines.push(line);
    const right = Math.max(best.x + best.w, line.x + line.w);
    best.x = Math.min(best.x, line.x); best.w = right - best.x;
    best.h = line.y + line.h - best.y;
  }
  return blocks.map(b => ({
    ...b,
    text: b.lines.map(l => l.text.trim()).join('\n')
      .replace(/([A-Za-z])-\n(?=[a-z])/g, '$1').replace(/\n/g, ' ').replace(/\s+/g, ' ').trim(),
  }));
}

function splitZhSentences(text) {
  const parts = [];
  const re = /[^。！？；\n]+[。！？；]?/g;
  let m;
  while ((m = re.exec(text))) {
    if (m[0].trim()) parts.push({text: m[0], start: m.index, end: m.index + m[0].length});
  }
  if (!parts.length && text) parts.push({text, start: 0, end: text.length});
  return parts;
}

function splitEnSentences(text) {
  const parts = [];
  let start = 0;
  const emit = end => {
    while (start < end && /\s/.test(text[start])) start++;
    if (end > start) parts.push({text: text.slice(start, end), start, end});
    start = end;
  };
  for (let i = 0; i < text.length; i++) {
    if (!/[.!?\n]/.test(text[i])) continue;
    if (text[i] !== '\n' && i + 1 < text.length && !/\s/.test(text[i + 1])) continue;
    if (text[i] === '.' && /(?:\b(?:Dr|Mr|Mrs|Ms|Prof|Fig|Figs|Eq|Eqs|Ref|Refs|vs|etc)|\bet al|\be\.g|\bi\.e|\b[A-Z])\.$/i.test(text.slice(start, i + 1))) continue;
    emit(i + 1);
  }
  emit(text.length);
  return parts;
}

function snapEnRange(text, start, end) {
  let s = Math.max(0, Math.min(start, text.length));
  let e = Math.max(s, Math.min(end, text.length));
  while (s > 0 && /[A-Za-z0-9'’-]/.test(text[s - 1])) s--;
  while (e < text.length && /[A-Za-z0-9'’-]/.test(text[e])) e++;
  while (s < e && /\s/.test(text[s])) s++;
  while (e > s && /\s/.test(text[e - 1])) e--;
  return [s, e];
}

/** Map a selection inside translation text back to a range in the English source. */
function mapSelectionToSource(source, translation, selStart, selEnd) {
  return mapSentenceRange(translation, source, selStart, selEnd, false);
}

function lineToRect(line, size, leftFrac = 0, rightFrac = 1) {
  const lf = Math.max(0, Math.min(1, leftFrac));
  const rf = Math.max(lf, Math.min(1, rightFrac));
  const x = line.x + line.w * lf;
  const w = Math.max(line.w * (rf - lf), Math.max(4, line.h * 0.4));
  return {
    left: (x / size.width) * 100,
    top: (line.y / size.height) * 100,
    width: (w / size.width) * 100,
    height: (Math.max(line.h, 4) / size.height) * 100,
  };
}

/** Turn a character range in block.text into page-percentage highlight rects. */
function sourceOffsetsToRects(block, size, start, end) {
  const text = block.text || '';
  const lines = block.lines || [];
  start = Math.max(0, Math.min(start, text.length));
  end = Math.max(start, Math.min(end, text.length));
  if (!lines.length || !size?.width || !size?.height) return [];
  if (start >= end) {
    // Fallback: whole paragraph if range collapsed.
    return lines.map(l => lineToRect(l, size));
  }

  // 1) Proportional mapping by line character weight (stable; does not need exact string match).
  const weights = lines.map(l => Math.max(1, (l.text || '').replace(/\s+/g, ' ').trim().length));
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  let acc = 0;
  const spans = lines.map((line, i) => {
    const share = text.length * (weights[i] / totalW);
    const s = Math.round(acc);
    acc += share;
    const e = i === lines.length - 1 ? text.length : Math.round(acc);
    return {line, s, e: Math.max(s + 1, e)};
  });

  const rects = [];
  for (const span of spans) {
    const a = Math.max(start, span.s);
    const b = Math.min(end, span.e);
    if (a >= b) continue;
    const len = Math.max(1, span.e - span.s);
    rects.push(lineToRect(span.line, size, (a - span.s) / len, (b - span.s) / len));
  }
  if (rects.length) return rects;

  // 2) Last resort: highlight every line of the active paragraph.
  return lines.map(l => lineToRect(l, size));
}

function selectionOffsetsInNode(root) {
  if (!root) return null;
  const sel = root.ownerDocument.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  // Accept selection if any endpoint / ancestor is inside the result box.
  const inside = root.contains(range.commonAncestorContainer)
    || root.contains(sel.anchorNode)
    || root.contains(sel.focusNode);
  if (!inside) return null;

  // Clamp range to root so offsets stay correct even if focus landed outside.
  const clipped = range.cloneRange();
  try {
    if (!root.contains(clipped.startContainer)) clipped.setStart(root, 0);
    if (!root.contains(clipped.endContainer)) {
      clipped.setEnd(root, root.childNodes.length);
    }
  } catch { /* keep original */ }

  const pre = clipped.cloneRange();
  pre.selectNodeContents(root);
  pre.setEnd(clipped.startContainer, clipped.startOffset);
  const start = pre.toString().length;
  const end = start + clipped.toString().length;
  if (end <= start) return null;
  return {start, end, text: clipped.toString()};
}

function* selectedTextRects(layer, range) {
  const doc = layer.ownerDocument;
  const walker = doc.createTreeWalker(layer, doc.defaultView.NodeFilter.SHOW_TEXT);
  const glyphRange = doc.createRange();
  // A range covering a whole PDF.js span returns both the element box and the text box.
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.data.trim() || !range.intersectsNode(node)) continue;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    if (end <= start) continue;
    glyphRange.setStart(node, start);
    glyphRange.setEnd(node, end);
    const span = node.parentElement?.closest('.textLayerNode[data-idx]');
    for (const rect of glyphRange.getClientRects()) yield {rect, span};
  }
}

function pdfPageContentRect(page) {
  // PDF.js places the visible paper inside a bordered .page wrapper.
  for (const selector of [':scope > .canvasWrapper', ':scope > .textLayer']) {
    const bounds = page.querySelector(selector)?.getBoundingClientRect();
    if (bounds?.width && bounds.height) return bounds;
  }
  return page.getBoundingClientRect();
}

function markupLineBands(rects, metrics, pageAspect) {
  const rows = [];
  for (const [index, rect] of rects.entries()) {
    const metric = metrics[index];
    const baseline = metric?.baseline;
    const em = metric?.em ?? rect.height;
    const top = metric ? Math.max(0, baseline - 0.90 * em) : rect.top;
    const bottom = metric ? Math.min(100, baseline + 0.23 * em) : rect.top + rect.height;
    const center = (top + bottom) / 2;
    const underline = metric ? baseline + em * 0.12
      : Number.isFinite(rect.underline) ? rect.top + rect.height * rect.underline : null;
    const run = {left: rect.left, right: rect.left + rect.width, top, bottom, center, baseline, em, underline};
    const row = rows.find(({reference}) => {
      if (baseline != null && reference.baseline != null) {
        return Math.abs(baseline - reference.baseline) <= 0.24 * Math.min(em, reference.em);
      }
      const overlap = Math.min(bottom, reference.bottom) - Math.max(top, reference.top);
      const heights = [bottom - top, reference.bottom - reference.top];
      return overlap >= 0.55 * Math.min(...heights)
        && Math.abs(center - reference.center) <= 0.34 * Math.max(...heights);
    });
    if (row) row.runs.push(run);
    else rows.push({reference: run, runs: [run]});
  }

  const bands = [];
  for (const {runs} of rows.sort((a, b) => a.reference.center - b.reference.center)) {
    let band = null;
    for (const run of runs.sort((a, b) => a.left - b.left)) {
      // Bridge gaps between words and punctuation, while keeping separate columns apart.
      if (!band || run.left - band.right > 0.66 * Math.min(run.em, band.em) * pageAspect) {
        band = {...run};
        bands.push(band);
        continue;
      }
      band.right = Math.max(band.right, run.right);
      band.top = Math.min(band.top, run.top);
      band.bottom = Math.max(band.bottom, run.bottom);
      band.em = Math.min(band.em, run.em);
      if (run.underline != null) band.underline = Math.max(band.underline ?? run.underline, run.underline);
    }
  }
  return bands.map(band => {
    const height = band.bottom - band.top;
    const rect = {left: band.left, top: band.top, width: band.right - band.left, height};
    if (band.underline != null && band.underline >= band.top && band.underline <= band.bottom) {
      rect.underline = (band.underline - band.top) / height;
    }
    return rect;
  });
}

const DEFAULT_SETTINGS = {
  enabled: false,
  showSource: true,
  delay: 600,
  maxChars: 5000,
  fontSize: 15,
  cardWidth: 420,
  autoPin: false,
  savedLeft: null,
  savedTop: null,
  previewColor: '#d5a63c',
  markColor: '#d5a63c',
  markStyle: 'highlight',
  alwaysOnTop: false,
  colorPresets: null,
  stickers: {},
  highlights: {}, // { [filePath]: [{id, page, text, zh, rects, color, style}] }
};

const MARK_STYLES = {
  highlight: '高亮',
  underline: '下划线',
  squiggly: '波浪线',
  strikeout: '删除线',
};

function markStyle(style) {
  return Object.hasOwn(MARK_STYLES, style) ? style : 'highlight';
}

function addMarkStyleSymbol(button, style) {
  const label = MARK_STYLES[style];
  button.dataset.markStyle = style;
  button.title = label;
  button.setAttribute('aria-label', label);
  const symbol = button.appendChild(button.ownerDocument.createElement('span'));
  symbol.className = 'pdf-hover-style-symbol';
  symbol.setAttribute('aria-hidden', 'true');
  symbol.textContent = 'A';
}

function rotateMarkRect(rect, rotation) {
  const {left, top, width, height} = rect;
  if (rotation === 90) return {left: 100 - top - height, top: left, width: height, height: width};
  if (rotation === 180) return {left: 100 - left - width, top: 100 - top - height, width, height};
  if (rotation === 270) return {left: top, top: 100 - left - width, width: height, height: width};
  return rect;
}

const COLOR_PRESETS = [
  {name: '麦穗金', value: '#d5a63c'},
  {name: '鼠尾草', value: '#559b8e'},
  {name: '雾霭蓝', value: '#7298c4'},
  {name: '鸢尾紫', value: '#a58bbb'},
  {name: '蔷薇粉', value: '#d58b99'},
  {name: '陶土橙', value: '#d88b64'},
];
const QUICK_COLOR_COUNT = 3;

function normalizeHex(value) {
  const hex = String(value || '').trim().replace(/^#?/, '#').toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(hex)) return hex;
  if (/^#[0-9a-f]{3}$/.test(hex)) return '#' + [...hex.slice(1)].map(c => c + c).join('');
  return null;
}

function normalizePresets(value) {
  const colors = Array.isArray(value) ? value.slice(0, 16).map((c, i) => ({
    name: String(c?.name || `颜色 ${i + 1}`).trim().slice(0, 24) || `颜色 ${i + 1}`,
    value: normalizeHex(c?.value),
  })).filter(c => c.value) : [];
  if (!colors.length) return COLOR_PRESETS.map(c => ({...c}));
  for (const fallback of COLOR_PRESETS) {
    if (colors.length >= QUICK_COLOR_COUNT) break;
    if (!colors.some(color => color.value === fallback.value)) colors.push({...fallback});
  }
  return colors;
}

// Translation can reorder words. Link complete sentences rather than claim word alignment.
function mapSentenceRange(source, target, start, end, sourceIsEnglish) {
  if (!source || !target || start >= end) return null;
  const from = sourceIsEnglish ? splitEnSentences(source) : splitZhSentences(source);
  const to = sourceIsEnglish ? splitZhSentences(target) : splitEnSentences(target);
  const hits = from.map((part, i) => part.start < end && part.end > start ? i : -1).filter(i => i >= 0);
  if (!hits.length || !to.length) return null;
  const first = Math.min(to.length - 1, Math.floor(hits[0] * to.length / from.length));
  const last = Math.min(to.length - 1, Math.max(first, Math.ceil((hits[hits.length - 1] + 1) * to.length / from.length) - 1));
  return [to[first].start, to[last].end];
}

function normalizeText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function hexToRgb(hex) {
  const m = String(hex || '').trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return {r: 245, g: 158, b: 11};
  const n = parseInt(m[1], 16);
  return {r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255};
}

function colorStyle(hex, mode = 'highlight', alphaFill = 0.42) {
  const {r, g, b} = hexToRgb(hex);
  const color = `rgb(${r}, ${g}, ${b})`;
  let background = `rgba(${r}, ${g}, ${b}, ${alphaFill})`;
  let borderBottom = 'none';
  if (mode === 'underline') {
    background = 'transparent';
    borderBottom = `2px solid ${color}`;
  }
  if (mode === 'strikeout') background = `linear-gradient(${color}, ${color}) center / 100% 2px no-repeat`;
  if (mode === 'squiggly') {
    background = [
      `radial-gradient(ellipse at 50% 100%, transparent 37%, ${color} 43% 65%, transparent 72%) left bottom 2px / 7px 3px repeat-x`,
      `radial-gradient(ellipse at 50% 0%, transparent 37%, ${color} 43% 65%, transparent 72%) 3.5px bottom / 7px 3px repeat-x`,
    ].join(', ');
  }
  return {background, border: 'none', borderBottom, boxShadow: 'none'};
}

function rectsOverlapPct(a, b) {
  const ax2 = a.left + a.width, ay2 = a.top + a.height;
  const bx2 = b.left + b.width, by2 = b.top + b.height;
  return a.left < bx2 && ax2 > b.left && a.top < by2 && ay2 > b.top;
}

class PdfHoverPopoutView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return EXTERNAL_VIEW_TYPE; }
  getDisplayText() { return 'PDF 对照翻译'; }
  getIcon() { return 'languages'; }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass('pdf-hover-popout-host');
    this.plugin.mountExternalView(this);
  }

  onResize() { this.plugin?.mountExternalView(this); }

  async onClose() {
    if (this.plugin.externalView === this) {
      this.plugin.returnToFloatingCard();
    }
  }
}

module.exports = class PdfHoverTranslator extends Plugin {
  async onload() {
    this.settings = {...DEFAULT_SETTINGS, ...await this.loadData()};
    delete this.settings.contentLock;
    if (!this.settings.highlights || typeof this.settings.highlights !== 'object') {
      this.settings.highlights = {};
    }
    this.settings.stickers ||= {};
    this.settings.colorPresets = normalizePresets(this.settings.colorPresets);
    this.settings.markColor = normalizeHex(this.settings.markColor) || DEFAULT_SETTINGS.markColor;
    // Older versions had an independent cyan preview, hiding the selected underline color.
    this.settings.previewColor = this.settings.markColor;
    this.pdfWrites = new Map();
    this.pageCache = new WeakMap();
    this.cache = new Map();
    this.docs = new Set();
    this.sequence = 0;
    this.active = null;
    this.pinned = false;
    this.userPlaced = false;
    this.drag = null;
    this.resize = null;
    this.reversePreview = null;
    this.pdfRefreshes = new Map();
    this.liveMarkupViews = new Map();
    this.embeddedMarks = new WeakMap();
    this._migratedPdf = new Set();
    this.externalLeaf = null;
    this._unloading = false;
    this.externalView = null;
    this.externalWindowDoc = null;

    this.registerView(EXTERNAL_VIEW_TYPE, leaf => new PdfHoverPopoutView(leaf, this));
    this.bindDocument(document);
    this.app.workspace.iterateAllLeaves(leaf => this.bindDocument(leaf.containerEl.ownerDocument));
    this.registerEvent(this.app.workspace.on('window-open', (workspaceWindow, w) => {
      const doc = w?.document || workspaceWindow?.win?.document;
      if (doc) this.bindDocument(doc);
    }));
    this.registerEvent(this.app.workspace.on('window-close', (_w, w) => {
      if (!w?.document) return;
      this.resetDocumentHover(w.document);
      for (const [view, refresh] of this.pdfRefreshes) {
        if (refresh.win === w) this.finishPdfRefresh(view);
      }
      this.docs.delete(w.document);
    }));
    // Marks use %-of-page geometry and scale with zoom; only ensure missing layers after layout settles.
    this.registerEvent(this.app.workspace.on('layout-change', () => this.scheduleEnsureMarks(450)));
    this.registerEvent(this.app.workspace.on('file-open', () => this.scheduleEnsureMarks(300)));
    this.registerEvent(this.app.workspace.on('active-leaf-change', leaf => {
      if (leaf?.containerEl) this.bindDocument(leaf.containerEl.ownerDocument);
      if (this.selectionTools && leaf !== this.selectionTools.info.leaf) this.closeSelectionTools();
      if (leaf !== this.externalLeaf && leaf !== this.active?.leaf) this.unlockContent();
      if (leaf !== this.externalLeaf && this.hoverCandidate?.leaf && this.hoverCandidate.leaf !== leaf) this.cancelHoverCandidate();
      this.scheduleEnsureMarks(250);
    }));

    this.addCommand({
      id: 'toggle',
      name: '开启 / 关闭 PDF 悬停翻译',
      callback: async () => {
        await this.setTranslationEnabled(!this.settings.enabled);
        new Notice(this.settings.enabled
          ? 'PDF 悬停翻译已开启：鼠标停留在一段文字上'
          : 'PDF 悬停翻译已关闭');
      },
    });
    this.addCommand({
      id: 'toggle-pin',
      name: '固定 / 取消固定翻译浮窗',
      callback: () => {
        if (!this.card || this.card.hidden) {
          new Notice('当前没有打开的翻译浮窗');
          return;
        }
        this.togglePin();
        new Notice(this.pinned ? '翻译浮窗已固定' : '翻译浮窗已取消固定');
      },
    });
    this.addCommand({
      id: 'toggle-content-lock',
      name: '锁定内容 / 跟随切换',
      callback: () => {
        if (!this.card || this.card.hidden) {
          new Notice('当前没有打开的翻译浮窗');
          return;
        }
        if (this.toggleContentLock()) new Notice(this.lockedContext ? '已锁定当前段落' : '已恢复悬停翻译');
      },
    });
    this.addCommand({
      id: 'toggle-external-window',
      name: '切换 PDF 翻译浮窗到独立窗口',
      callback: () => this.toggleExternalWindow(),
    });
    this.addCommand({
      id: 'open-main-panel',
      name: '在 Obsidian 主窗口打开 PDF 对照翻译面板',
      callback: () => this.openTranslationPanel(false),
    });
    this.addCommand({
      id: 'toggle-always-on-top',
      name: '切换独立翻译窗口始终置顶',
      callback: () => this.toggleAlwaysOnTop(),
    });
    this.addCommand({
      id: 'confirm-reverse-highlight',
      name: '确认反选标记 / 取消 PDF 选中标记',
      hotkeys: [{modifiers: ['Alt'], key: 'H'}],
      callback: () => this.handleHighlightHotkey(),
    });
    this.addCommand({
      id: 'clear-pdf-highlights',
      name: '清除当前 PDF 的全部永久高亮',
      callback: () => this.clearHighlightsForActiveFile(),
    });
    this.addSettingTab(new HoverSettings(this.app, this));
    this.applyHighlightColors();
    this.scheduleEnsureMarks(400);
  }

  scheduleEnsureMarks(delay = 400) {
    clearTimeout(this._ensureMarksTimer);
    this._ensureMarksTimer = window.setTimeout(() => this.ensurePermanentMarks(), delay);
  }

  ensurePermanentMarks() {
    const leaves = this.app.workspace.getLeavesOfType('pdf');
    const views = new Set(leaves.map(leaf => leaf.view));
    for (const [view, state] of this.liveMarkupViews) {
      if (!views.has(view) || view.viewer?.child?.pdfViewer?.pdfDocument !== state.pdf) this.clearLiveMarkup(view);
    }
    for (const leaf of leaves) {
      this.ensurePdfToolbar(leaf.view);
      const file = leaf.view?.file;
      if (!file) continue;
      if (!this._migratedPdf.has(file.path)) this.migrateFileHighlightsToPdf(file.path);
      this.paintMarksForView(leaf.view, file.path);
    }
  }

  ensurePdfToolbar(view) {
    const host = view?.containerEl.querySelector('.pdf-toolbar:not(.pdf-findbar) .pdf-toolbar-right');
    if (!host || host.querySelector('.pdf-hover-toolbar')) return;
    const doc = host.ownerDocument;
    const toolbar = doc.createElement('div');
    toolbar.className = 'pdf-hover-toolbar';
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', 'PDF 翻译与标注');
    const addButton = (parent, label, tooltip, action) => {
      const button = parent.appendChild(doc.createElement('button'));
      button.type = 'button';
      button.className = 'pdf-hover-toolbar-button';
      button.title = tooltip;
      button.setAttribute('aria-label', label);
      button.addEventListener('click', async () => {
        try { await action(button); }
        catch (err) { new Notice(`无法更新 PDF 工具栏：${err.message || err}`); }
      });
      return button;
    };
    const addToggle = (key, label, icon, tooltip, action) => {
      const button = addButton(toolbar, label, tooltip, action);
      button.dataset.action = key;
      setIcon(button.appendChild(doc.createElement('span')), icon);
      const text = button.appendChild(doc.createElement('span'));
      text.className = 'pdf-hover-toolbar-label';
      text.textContent = label;
    };
    addToggle('translate', '悬停翻译', 'languages', '开启或关闭整段悬停翻译',
      () => this.setTranslationEnabled(!this.settings.enabled));
    addToggle('source', '显示原文', 'eye', '在翻译卡中显示或隐藏原文',
      () => this.setSourceVisible(!this.settings.showSource));

    const styles = toolbar.appendChild(doc.createElement('div'));
    styles.className = 'pdf-hover-toolbar-group';
    styles.setAttribute('role', 'group');
    styles.setAttribute('aria-label', '标注样式');
    for (const [style, label] of Object.entries(MARK_STYLES)) {
      const button = addButton(styles, label, label, () => this.setMarkStyle(style));
      button.addEventListener('pointerdown', event => event.preventDefault());
      addMarkStyleSymbol(button, style);
    }

    const colors = toolbar.appendChild(doc.createElement('div'));
    colors.className = 'pdf-hover-toolbar-group';
    colors.setAttribute('role', 'group');
    colors.setAttribute('aria-label', '标注颜色');
    for (let i = 0; i < QUICK_COLOR_COUNT; i++) {
      const button = addButton(colors, '', '', button => this.setMarkColor(button.dataset.color));
      button.dataset.quickColor = String(i);
      button.addEventListener('pointerdown', event => event.preventDefault());
      const swatch = button.appendChild(doc.createElement('span'));
      swatch.className = 'pdf-hover-toolbar-swatch';
    }
    const more = addButton(colors, '更多颜色', '选择或自定义标注颜色', () => this.openColorSettings());
    more.dataset.action = 'colors';
    more.setAttribute('aria-haspopup', 'dialog');
    const icon = more.appendChild(doc.createElement('span'));
    icon.className = 'pdf-hover-more-color-icon';
    setIcon(icon, 'palette');
    const current = more.appendChild(doc.createElement('span'));
    current.className = 'pdf-hover-toolbar-swatch';
    host.appendChild(toolbar);
    this.syncPdfToolbar(toolbar);
  }

  syncPdfToolbar(toolbar) {
    const values = {translate: this.settings.enabled, source: this.settings.showSource};
    for (const [action, active] of Object.entries(values)) {
      const button = toolbar.querySelector(`[data-action="${action}"]`);
      button?.setAttribute('aria-pressed', String(active));
    }
    const currentStyle = this.currentMarkStyle();
    for (const button of toolbar.querySelectorAll('[data-mark-style]')) {
      button.setAttribute('aria-pressed', String(button.dataset.markStyle === currentStyle));
    }
    const currentColor = this.settings.markColor;
    const quickColors = this.settings.colorPresets.slice(0, QUICK_COLOR_COUNT);
    for (const button of toolbar.querySelectorAll('[data-quick-color]')) {
      const color = quickColors[Number(button.dataset.quickColor)];
      button.dataset.color = color.value;
      button.style.setProperty('--swatch', color.value);
      button.title = `${color.name} ${color.value}`;
      button.setAttribute('aria-label', `标注颜色：${button.title}`);
      button.setAttribute('aria-pressed', String(color.value === currentColor));
    }
    const more = toolbar.querySelector('[data-action="colors"]');
    const isExtra = !quickColors.some(color => color.value === currentColor);
    more.classList.toggle('is-extra-color', isExtra);
    more.style.setProperty('--swatch', currentColor);
    more.title = isExtra ? `更多颜色（当前 ${currentColor}）` : '更多颜色与快捷色设置';
    more.setAttribute('aria-label', more.title);
  }

  syncPdfToolbars() {
    for (const doc of this.docs) {
      doc.querySelectorAll('.pdf-hover-toolbar').forEach(toolbar => this.syncPdfToolbar(toolbar));
    }
  }

  openColorSettings() {
    if (this.colorModal) return;
    this.colorModal = new PdfColorModal(this);
    this.colorModal.open();
  }

  async setTranslationEnabled(enabled) {
    this.settings.enabled = enabled;
    this.syncPdfToolbars();
    if (enabled) {
      if (this.externalLeaf && !this.active && this.result) this.result.textContent = '在 PDF 中悬停一段文字，译文会显示在这里。';
    } else {
      this.hide(true, true);
    }
    await this.saveData(this.settings);
  }

  async setSourceVisible(visible) {
    this.settings.showSource = visible;
    this.syncPdfToolbars();
    this.syncSourceVisibility();
    if (this.active) this.position();
    await this.saveData(this.settings);
  }

  syncSourceVisibility() {
    if (this.source) this.source.hidden = !this.settings.showSource || !this.source.textContent;
    this.updateFooter();
  }

  paintFileMarks(filePath) {
    for (const leaf of this.app.workspace.getLeavesOfType('pdf')) {
      if (leaf.view.file?.path === filePath) this.paintMarksForView(leaf.view, filePath);
    }
  }

  paintMarksForView(view, filePath) {
    const rotation = view.viewer?.child?.pdfViewer?.pdfViewer?.pagesRotation || 0;
    for (const page of view.containerEl.querySelectorAll('.page[data-page-number]')) {
      const number = Number(page.dataset.pageNumber);
      this.paintPermanentForPage(page, filePath, number, true, rotation);
      this.paintStickersForPage(page, filePath, number);
      this.paintLiveMarkupForPage(view, page, number);
    }
  }

  applyHighlightColors() {
    const preview = this.settings.markColor || DEFAULT_SETTINGS.markColor;
    const mark = this.settings.markColor || DEFAULT_SETTINGS.markColor;
    const root = document.documentElement;
    root.style.setProperty('--pdf-hover-preview-color', preview);
    root.style.setProperty('--pdf-hover-mark-color', mark);
    if (this.card) {
      this.card.style.setProperty('--pdf-hover-preview-color', preview);
      this.card.style.setProperty('--pdf-hover-mark-color', mark);
    }
    for (const doc of this.docs) {
      doc.documentElement.style.setProperty('--pdf-hover-preview-color', preview);
      doc.documentElement.style.setProperty('--pdf-hover-mark-color', mark);
      for (const button of doc.querySelectorAll('.pdf-hover-palette .pdf-hover-swatch')) {
        if (button.closest('.pdf-hover-mark-tools')) continue;
        const selected = button.dataset.color === mark;
        button.classList.toggle('is-active', selected);
        button.setAttribute('aria-pressed', String(selected));
      }
    }
    this.syncPdfToolbars();
  }

  currentMarkStyle() {
    return markStyle(this.settings.markStyle);
  }

  async setMarkStyle(mode) {
    const next = markStyle(mode);
    if (this.settings.markStyle === next) return;
    this.settings.markStyle = next;
    this.syncPdfToolbars();
    this.refreshSelectionTools();
    if (this.reversePreview) this.paintReversePreview();
    await this.saveData(this.settings);
  }

  async setMarkColor(hex) {
    const color = normalizeHex(hex);
    if (!color || color === this.settings.markColor) return;
    this.settings.markColor = color;
    this.settings.previewColor = color;
    this.applyHighlightColors();
    this.refreshSelectionTools();
    // Live-update only the current reverse preview; existing permanent marks keep their own color.
    if (this.active) this.markBlock();
    if (this.reversePreview) this.paintReversePreview();
    await this.saveData(this.settings);
  }

  async handleHighlightHotkey() {
    // 1) Confirm / unconfirm reverse preview from translation card.
    if (this.reversePreview) {
      await this.togglePermanentFromReverse();
      return;
    }
    // 2) Remove permanent marks overlapping the current PDF text selection.
    const removed = await this.removeHighlightsByPdfSelection();
    if (removed) return;
    new Notice('用法：译文反选后 Alt+H 写入 PDF 标记；或在 PDF 中选中已标记英文再按 Alt+H 取消');
  }

  getVaultPdfFile(filePath) {
    const f = this.app.vault.getAbstractFileByPath(filePath);
    return f instanceof TFile && f.extension === 'pdf' ? f : null;
  }

  async readPdfBytes(file) {
    const ab = await this.app.vault.readBinary(file);
    return ab instanceof Uint8Array ? ab : new Uint8Array(ab);
  }

  async writePdfBytes(file, bytes, removedIds = [], additions = []) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const copy = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    const retained = additions.length ? await this.retainPassivePdfViews(file) : [];
    try {
      this.freezePdfViews(file.path, removedIds, new Set(retained.map(entry => entry.view)));
    } catch (err) {
      console.warn('[pdf-hover-translator] could not preserve PDF frame', err);
    }
    try {
      await this.app.vault.modifyBinary(file, copy);
    } catch (err) {
      for (const view of this.pdfRefreshes.keys()) {
        if (view.file === file) this.finishPdfRefresh(view, file.path);
      }
      for (const entry of retained) {
        if (entry.skipped && entry.view.file === file) {
          entry.restore();
          entry.view.onLoadFile(file).catch(console.warn);
        }
      }
      throw err;
    } finally {
      for (const entry of retained) entry.restore();
    }
    for (const {view, pdf, skipped} of retained) {
      if (skipped && view.viewer?.child?.pdfViewer?.pdfDocument === pdf && view.file === file) {
        this.rememberLiveMarkup(view, pdf, additions);
      }
    }
  }

  async retainPassivePdfViews(file) {
    const workspace = this.app.workspace;
    const active = workspace.activeLeaf?.view;
    if (active?.file !== file || active.getViewType?.() !== 'pdf') return [];
    const retained = await Promise.all(workspace.getLeavesOfType('pdf').map(async ({view}) => {
      if (view === active || view.file !== file || this.pdfRefreshes.has(view)) return null;
      const app = view.viewer?.child?.pdfViewer;
      const pdf = app?.pdfDocument;
      const viewer = app?.pdfViewer;
      if (!pdf?.getDownloadInfo || !viewer?.container?.clientHeight || !viewer.eventBus?.on
        || typeof view.onLoadFile !== 'function') return null;
      let timer;
      // PDF.js opens the PDF by URL. Keep a viewer only when no old byte ranges remain to fetch.
      let complete;
      try {
        complete = await Promise.race([pdf.getDownloadInfo().then(() => true, () => false),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), 0); })]);
      } catch {
        return null;
      } finally { clearTimeout(timer); }
      if (!complete || this._unloading || workspace.activeLeaf?.view === view || view.file !== file
        || view.viewer?.child?.pdfViewer?.pdfDocument !== pdf) return null;
      const original = view.onLoadFile;
      const descriptor = Object.getOwnPropertyDescriptor(view, 'onLoadFile');
      if (descriptor && !descriptor.configurable) return null;
      const entry = {view, pdf, skipped: false, restore: () => {
        if (view.onLoadFile !== gate) return;
        if (descriptor) Object.defineProperty(view, 'onLoadFile', descriptor);
        else delete view.onLoadFile;
      }};
      // Obsidian's bound onModify calls this instance method during modifyBinary.
      const gate = function(target, ...args) {
        if (!entry.skipped && this === view && target === file && file.saving > 0 && view.file === file
          && view.viewer?.child?.pdfViewer?.pdfDocument === pdf) {
          entry.skipped = true;
          return Promise.resolve();
        }
        return original.call(this, target, ...args);
      };
      try { Object.defineProperty(view, 'onLoadFile', {configurable: true, writable: true, value: gate}); }
      catch { return null; }
      return entry;
    }));
    return retained.filter(Boolean);
  }

  rememberLiveMarkup(view, pdf, additions) {
    let state = this.liveMarkupViews.get(view);
    if (state?.pdf !== pdf) {
      this.clearLiveMarkup(view);
      const viewer = view.viewer.child.pdfViewer.pdfViewer;
      const bus = viewer.eventBus;
      const render = ({pageNumber}) => {
        if (view.viewer?.child?.pdfViewer?.pdfDocument !== pdf) { this.clearLiveMarkup(view); return; }
        const page = viewer.getPageView(pageNumber - 1)?.div;
        if (page) this.paintLiveMarkupForPage(view, page, pageNumber);
      };
      state = {pdf, viewer, bus, render, marks: new Map(), revision: 0};
      this.liveMarkupViews.set(view, state);
      bus.on('pagerendered', render);
    }
    const filePath = view.file.path;
    for (const mark of additions) state.marks.set(mark.id, {...mark, embedded: true});
    state.revision++;
    this.paintMarksForView(view, filePath);
  }

  clearLiveMarkup(view) {
    const state = this.liveMarkupViews.get(view);
    if (!state) return;
    this.liveMarkupViews.delete(view);
    state.bus.off('pagerendered', state.render);
    view.containerEl.querySelectorAll('.pdf-hover-live-mark-layer').forEach(layer => layer.remove());
  }

  paintLiveMarkupForPage(view, page, pageNumber) {
    const state = this.liveMarkupViews.get(view);
    if (!state || view.viewer?.child?.pdfViewer?.pdfDocument !== state.pdf) return;
    const marks = [...state.marks.values()].filter(mark => mark.page === pageNumber);
    if (!marks.length) return;
    const {width, height} = pdfPageContentRect(page);
    if (!width || !height) return;
    const rotation = state.viewer.pagesRotation || 0;
    const sig = `${state.revision}/${rotation}/${width}/${height}`;
    const previous = page.querySelector(':scope > .pdf-hover-live-mark-layer');
    if (previous?.dataset.sig === sig) return;
    const ns = 'http://www.w3.org/2000/svg';
    const layer = page.ownerDocument.createElementNS(ns, 'svg');
    layer.classList.add('pdf-hover-live-mark-layer');
    layer.dataset.sig = sig;
    layer.setAttribute('viewBox', `0 0 ${width} ${height}`);
    layer.setAttribute('aria-hidden', 'true');
    const scale = state.viewer.getPageView(pageNumber - 1)?.viewport?.scale || 1;
    const point = (left, top) => {
      const r = rotateMarkRect({left, top, width: 0, height: 0}, rotation);
      return [r.left * width / 100, r.top * height / 100];
    };
    for (const mark of marks) {
      const mode = markStyle(mark.style);
      const path = layer.ownerDocument.createElementNS(ns, 'path');
      path.dataset.highlightId = mark.id;
      const color = mark.color || DEFAULT_SETTINGS.markColor;
      if (mode === 'highlight') {
        path.setAttribute('d', mark.rects.map(rect => {
          const r = rotateMarkRect(rect, rotation);
          const x = r.left * width / 100, y = r.top * height / 100;
          const w = r.width * width / 100, h = r.height * height / 100;
          if (!mark.smoothHighlight) return `M${x} ${y} h${w} v${h} H${x} Z`;
          const vertical = Math.abs(rotation) % 180 === 90;
          const radius = Math.min((vertical ? w : h) * 0.12, (vertical ? h : w) / 4);
          const right = x + w, bottom = y + h;
          const arc = `A${radius} ${radius} 0 0 1`;
          return `M${x + radius} ${y} H${right - radius} ${arc} ${right} ${y + radius} `
            + `V${bottom - radius} ${arc} ${right - radius} ${bottom} H${x + radius} `
            + `${arc} ${x} ${bottom - radius} V${y + radius} ${arc} ${x + radius} ${y} Z`;
        }).join(' '));
        path.setAttribute('fill', color);
        path.setAttribute('fill-opacity', '0.35');
      } else {
        const smoothLines = mark.smoothLines === true;
        const strokeWidth = smoothLines ? (mode === 'squiggly' ? 0.85 : 0.95) : (mode === 'squiggly' ? 1 : 1.5);
        path.setAttribute('d', mark.rects.map(rect => {
          const offset = mode === 'strikeout' ? 0.5 : (rect.underline ?? 1);
          const y = rect.top + rect.height * offset;
          const start = point(rect.left, y), end = point(rect.left + rect.width, y);
          if (mode !== 'squiggly') return `M${start.join(' ')} L${end.join(' ')}`;
          const dx = end[0] - start[0], dy = end[1] - start[1];
          const length = Math.hypot(dx, dy);
          if (!length) return '';
          const steps = Math.max(2, Math.round(length / ((smoothLines ? 5.2 : 4.5) * scale)) * 2);
          const amplitude = (smoothLines ? 0.65 : 0.9) * scale;
          const at = (fraction, shift = 0) => [start[0] + dx * fraction - dy / length * shift,
            start[1] + dy * fraction + dx / length * shift].join(' ');
          const wave = [`M${at(0)}`];
          for (let i = 0; i < steps; i++) {
            const bend = i % 2 ? -amplitude : amplitude;
            wave.push(`C${at((i + 1/3) / steps, bend)} ${at((i + 2/3) / steps, bend)} ${at((i + 1) / steps)}`);
          }
          return wave.join(' ');
        }).join(' '));
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', color);
        path.setAttribute('stroke-width', String(strokeWidth * scale));
        if (smoothLines) {
          path.setAttribute('stroke-linecap', 'round');
          path.setAttribute('stroke-linejoin', 'round');
        }
      }
      layer.appendChild(path);
    }
    if (previous) previous.replaceWith(layer);
    else page.appendChild(layer);
  }

  capturePdfViewPosition(viewer) {
    const {container, currentScaleValue, currentScale, currentPageNumber, pagesRotation, scrollMode, spreadMode} = viewer;
    const {scrollLeft, scrollTop, clientWidth, clientHeight} = container;
    const anchor = viewer._location;
    const location = Number.isInteger(anchor?.pageNumber) && Number.isFinite(anchor.left) && Number.isFinite(anchor.top)
      ? {pageNumber: anchor.pageNumber, left: anchor.left, top: anchor.top} : null;
    return {currentScaleValue, currentScale, currentPageNumber, pagesRotation, scrollMode, spreadMode,
      scrollLeft, scrollTop, clientWidth, clientHeight, location};
  }

  restorePdfViewPosition(viewer, position) {
    if (!position) return true;
    const {container} = viewer;
    if (!container?.clientWidth || !container.clientHeight) return false;
    const {pagesRotation, scrollMode, spreadMode, currentScaleValue, currentScale, currentPageNumber} = position;
    if (Number.isInteger(scrollMode) && viewer.scrollMode !== scrollMode) viewer.scrollMode = scrollMode;
    if (Number.isInteger(spreadMode) && viewer.spreadMode !== spreadMode) viewer.spreadMode = spreadMode;
    if (Number.isInteger(pagesRotation) && viewer.pagesRotation !== pagesRotation) viewer.pagesRotation = pagesRotation;
    if (currentScaleValue != null && currentScaleValue !== '') {
      if (viewer.currentScaleValue !== currentScaleValue) viewer.currentScaleValue = currentScaleValue;
    } else if (Number.isFinite(currentScale) && currentScale > 0 && viewer.currentScale !== currentScale) {
      viewer.currentScale = currentScale;
    }
    // Page scrolling uses a local scroll offset, so it must select its page first.
    if (scrollMode === 3 && currentPageNumber !== viewer.currentPageNumber && currentPageNumber <= viewer.pagesCount) {
      viewer.currentPageNumber = currentPageNumber;
    }
    const resized = container.clientWidth !== position.clientWidth || container.clientHeight !== position.clientHeight;
    if (resized && position.location && viewer.scrollPageIntoView) {
      const {pageNumber, left, top} = position.location;
      const location = viewer._location;
      if (!location || location.pageNumber !== pageNumber || Math.abs(location.left - left) > 1 || Math.abs(location.top - top) > 1) {
        viewer.scrollPageIntoView({pageNumber, destArray: [null, {name: 'XYZ'}, left, top, null],
          ignoreDestinationZoom: true, allowNegativeOffset: true});
        viewer.update?.();
      }
      return true;
    }
    // On an unchanged layout, raw coordinates retain fractional offsets within the page.
    const left = Math.min(position.scrollLeft, Math.max(0, container.scrollWidth - container.clientWidth));
    const top = Math.min(position.scrollTop, Math.max(0, container.scrollHeight - container.clientHeight));
    if (Math.abs(container.scrollLeft - left) > 0.5 || Math.abs(container.scrollTop - top) > 0.5) {
      container.scrollLeft = left;
      container.scrollTop = top;
      viewer.update?.();
      return false;
    }
    return true;
  }

  freezePdfViews(filePath, removedIds, excluded = new Set()) {
    for (const leaf of this.app.workspace.getLeavesOfType('pdf')) {
      const view = leaf.view;
      if (view.file?.path !== filePath || excluded.has(view)) continue;
      const app = view.viewer?.child?.pdfViewer;
      const container = app?.pdfViewer?.container;
      if (!container?.isConnected || !app.pdfDocument) continue;
      const box = container.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) continue;
      const doc = container.ownerDocument;
      const win = doc.defaultView;
      const pages = app.pdfViewer._getVisiblePages?.()?.views || [];
      // A second write can supersede the first before the replacement pages are drawn.
      const previous = this.pdfRefreshes.get(view);
      if (previous) {
        previous.pdf = app.pdfDocument;
        previous.layoutPdf = null;
        previous.readyFrame = false;
        clearTimeout(previous.timeout);
        previous.timeout = setTimeout(() => this.finishPdfRefresh(view, filePath), 10000);
        continue;
      }
      const refresh = {win, pdf: app.pdfDocument, readyFrame: false, position: this.capturePdfViewPosition(app.pdfViewer)};
      refresh.cover = this.capturePdfRefreshCover(doc, box, pages, removedIds);
      const navigation = new AbortController();
      refresh.navigation = navigation;
      const releasePosition = event => {
        if (!event.isTrusted) return;
        if (event.type === 'keydown' && !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return;
        // A user deliberately navigating this pane takes precedence over the saved position.
        refresh.position = null;
        refresh.cover?.remove();
        navigation.abort();
      };
      for (const type of ['pointerdown', 'wheel', 'keydown']) {
        view.containerEl.addEventListener(type, releasePosition, {capture: true, passive: true, signal: navigation.signal});
      }
      this.pdfRefreshes.set(view, refresh);
      refresh.timeout = setTimeout(() => this.finishPdfRefresh(view, filePath), 10000);
      const frame = () => {
        if (view.file?.path !== filePath || !view.containerEl.isConnected || view.containerEl.ownerDocument !== doc) {
          this.finishPdfRefresh(view, filePath);
          return;
        }
        const updated = view.viewer?.child?.pdfViewer;
        const viewer = updated?.pdfViewer;
        const pdf = updated?.pdfDocument;
        if (pdf && pdf !== refresh.pdf && viewer?.pagesCount && updated.isInitialViewSet) {
          if (refresh.layoutPdf !== pdf) {
            refresh.layoutPdf = pdf;
            refresh.layoutReady = !viewer.pagesPromise;
            refresh.readyFrame = false;
            const layoutFinished = () => { if (refresh.layoutPdf === pdf) refresh.layoutReady = true; };
            viewer.pagesPromise?.then(layoutFinished, layoutFinished);
          }
          const positioned = this.restorePdfViewPosition(viewer, refresh.position);
          const visible = viewer._getVisiblePages?.()?.views || [];
          const ready = refresh.layoutReady && positioned && visible.length
            && visible.every(({view: page}) => page.renderingState === 3
              && page.div.querySelector('.canvasWrapper > canvas:not([hidden])'));
          if (ready && refresh.readyFrame) {
            this.finishPdfRefresh(view, filePath);
            return;
          }
          refresh.readyFrame = ready;
        }
        refresh.frame = win.requestAnimationFrame(frame);
      };
      refresh.frame = win.requestAnimationFrame(frame);
    }
  }

  capturePdfRefreshCover(doc, box, pages, removedIds) {
    if (!pages.some(({view}) => view.div.querySelector('.canvasWrapper > canvas:not([hidden])'))) return null;
    const cover = doc.createElement('div');
    cover.className = 'pdf-hover-refresh-cover';
    cover.setAttribute('aria-hidden', 'true');
    Object.assign(cover.style, {
      left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`,
    });
    const win = doc.defaultView;
    const ratio = Math.min(win.devicePixelRatio || 1, 1.5);
    const image = cover.appendChild(doc.createElement('canvas'));
    image.width = Math.ceil(box.width * ratio);
    image.height = Math.ceil(box.height * ratio);
    const paint = image.getContext('2d');
    if (!paint) return null;
    paint.scale(ratio, ratio);
    for (const {view: page} of pages) {
      const canvas = page.div.querySelector('.canvasWrapper > canvas:not([hidden])');
      if (!canvas?.width || !canvas.height) continue;
      const area = canvas.getBoundingClientRect();
      paint.filter = win.getComputedStyle(canvas).filter;
      paint.drawImage(canvas, area.left - box.left, area.top - box.top, area.width, area.height);
      for (const layer of page.div.querySelectorAll(':scope > .pdf-hover-perm-layer, :scope > .pdf-hover-reverse-layer, :scope > .pdf-hover-sticker-layer')) {
        const clone = cover.appendChild(layer.cloneNode(true));
        if (removedIds.length) clone.querySelectorAll('[data-highlight-id]').forEach(el => {
          if (removedIds.includes(el.dataset.highlightId)) el.remove();
        });
        const r = layer.getBoundingClientRect();
        Object.assign(clone.style, {
          left: `${r.left - box.left}px`, top: `${r.top - box.top}px`, width: `${r.width}px`, height: `${r.height}px`,
        });
      }
    }
    doc.body.appendChild(cover);
    return cover;
  }

  finishPdfRefresh(view, filePath) {
    const refresh = this.pdfRefreshes.get(view);
    if (!refresh) return;
    this.pdfRefreshes.delete(view);
    refresh.win.cancelAnimationFrame(refresh.frame);
    refresh.navigation.abort();
    clearTimeout(refresh.timeout);
    try {
      if (filePath && view.file?.path === filePath) {
        this.paintFileMarks(filePath);
        if (this.reversePreview?.filePath === filePath) this.paintReversePreview();
      }
    } finally { refresh.cover?.remove(); }
  }


  queuePdfWrite(filePath, operation) {
    const previous = this.pdfWrites.get(filePath) || Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    this.pdfWrites.set(filePath, next);
    next.finally(() => { if (this.pdfWrites.get(filePath) === next) this.pdfWrites.delete(filePath); }).catch(() => {});
    return next;
  }

  persistMarkToPdf(filePath, mark) {
    return this.queuePdfWrite(filePath, () => this._persistMarkToPdf(filePath, mark));
  }

  _persistMarkToPdf(filePath, mark, requireExisting = false) {
    return this.persistMarksToPdf(filePath, [mark], requireExisting);
  }

  async persistMarksToPdf(filePath, marks, requireExisting = false) {
    const file = this.getVaultPdfFile(filePath);
    if (!file) throw new Error('找不到对应的 PDF 文件');
    let bytes = await this.readPdfBytes(file);
    let appendOnly = !requireExisting && marks.every(mark => Object.hasOwn(MARK_STYLES, mark.style));
    for (const mark of marks) {
      const result = await embedMarkup(bytes, {
        pageIndex: Math.max(0, (mark.page || 1) - 1),
        rects: mark.rects || [],
        position: mark.position,
        color: mark.color || this.settings.markColor || DEFAULT_SETTINGS.markColor,
        style: mark.style === 'sticky' ? 'sticky' : markStyle(mark.style),
        id: mark.id,
        requireExisting,
        contents: mark.contents ?? [mark.zh, mark.style === 'sticky' && mark.note ? `笔记：${mark.note}` : '', mark.text].filter(Boolean).join('\n---\n'),
        note: mark.style === 'sticky' ? undefined : mark.note,
        smoothHighlight: mark.smoothHighlight === true,
        smoothLines: mark.smoothLines === true,
      }, {reportReplacement: true});
      bytes = result.bytes;
      if (result.replaced) appendOnly = false;
    }
    await this.writePdfBytes(file, bytes, [], appendOnly ? marks : []);
    for (const mark of marks) mark.embedded = true;
  }

  async _eraseMarksFromPdf(filePath, ids) {
    const file = this.getVaultPdfFile(filePath);
    if (!ids?.length) return 0;
    if (!file) throw new Error('找不到对应的 PDF 文件');
    const input = await this.readPdfBytes(file);
    const {bytes, removed} = await removeMarkupByIds(input, ids);
    if (removed > 0) await this.writePdfBytes(file, bytes, ids);
    return removed;
  }

  /** Write any legacy in-plugin-only marks into the PDF once per file/session. */
  async migrateFileHighlightsToPdf(filePath) {
    return this.queuePdfWrite(filePath, () => this._migrateFileHighlightsToPdf(filePath));
  }

  async _migrateFileHighlightsToPdf(filePath) {
    if (this._migratedPdf.has(filePath)) return;
    const list = this.settings.highlights[filePath];
    if (!list?.length) {
      this._migratedPdf.add(filePath);
      return;
    }
    const pending = list.filter(h => !h.embedded && h.rects?.length);
    if (!pending.length) {
      this._migratedPdf.add(filePath);
      return;
    }
    const file = this.getVaultPdfFile(filePath);
    if (!file) return;
    this._migratedPdf.add(filePath);
    try {
      new Notice(`正在把 ${pending.length} 处旧标记写入 PDF 文件…`);
      let bytes = await this.readPdfBytes(file);
      for (const mark of pending) {
        bytes = await embedMarkup(bytes, {
          pageIndex: Math.max(0, (mark.page || 1) - 1),
          rects: mark.rects,
          color: mark.color || DEFAULT_SETTINGS.markColor,
          style: markStyle(mark.style),
          id: mark.id,
          contents: mark.contents ?? [mark.zh, mark.text].filter(Boolean).join('\n---\n'),
          note: mark.note,
        });
      }
      await this.writePdfBytes(file, bytes);
      for (const mark of pending) mark.embedded = true;
      this.paintFileMarks(filePath);
      await this.saveData(this.settings);
      new Notice('旧标记已写入 PDF 文件，其他阅读器中也可查看');
    } catch (err) {
      this._migratedPdf.delete(filePath);
      console.warn('[pdf-hover-translator] migrate to PDF failed', err);
      new Notice('写入 PDF 失败：' + (err.message || err));
    }
  }

  bindDocument(doc) {
    if (this.docs.has(doc)) return;
    this.docs.add(doc);
    this.registerDomEvent(doc, 'pointermove', e => this.onPointerMove(e), true);
    const win = doc.defaultView;
    if (win) this.registerDomEvent(win, 'blur', () => {
      this.resetDocumentHover(doc);
      if (this.lockedContext?.page.ownerDocument === doc) this.unlockContent();
    });
    this.registerDomEvent(doc, 'visibilitychange', () => {
      if (doc.hidden) this.resetDocumentHover(doc);
    });
    this.registerDomEvent(doc, 'pointerdown', e => {
      if (e.target?.closest?.('.pdf-hover-selection-tools, .pdf-hover-toolbar [data-quick-color], .pdf-hover-toolbar [data-mark-style]')) return;
      this.closeSelectionTools();
      this.pdfSelectionPointer = null;
      if (e.button === 0 && e.target?.closest?.('.page[data-page-number] .textLayer')) {
        this.pdfSelectionPointer = {doc, id: e.pointerId};
      }
      if (e.target?.closest?.('.pdf-hover-mark-tools')) return;
      this.closeMarkTools();
      this.cancelHoverCandidate();
      if (this.pinned) return;
      if (!e.target?.closest?.('.pdf-hover-card, .pdf-hover-sticker, .pdf-hover-toolbar, .modal-container')) this.hide();
    }, true);
    this.registerDomEvent(doc, 'keydown', e => {
      if (e.key !== 'Escape') return;
      if (e.target?.closest?.('.modal-container')) return;
      if (this.selectionTools || this.selectionToolsDoc === doc) this.closeSelectionTools();
      else if (this.markTools || this.pendingMarkTools) this.closeMarkTools();
      else this.hide(true);
    }, true);
    this.registerDomEvent(doc, 'scroll', e => {
      const selectionPage = this.selectionTools?.info.anchorPage;
      if (selectionPage?.ownerDocument === doc && (e.target === doc || e.target?.contains?.(selectionPage))) {
        this.closeSelectionTools();
      }
      const target = this.markTools?.target || this.pendingMarkTools;
      if (target?.page.ownerDocument === doc && (e.target === doc || e.target?.contains?.(target.page)) && !this.markTools?.busy) {
        if (!this.pdfRefreshes.has(target.leaf.view)) this.closeMarkTools();
      }
      const context = this.hoverCandidate || this.active;
      if (context?.page.ownerDocument === doc && (e.target === doc || e.target?.contains?.(context.page))
        && !this.pdfRefreshes.has(context.leaf.view)) this.scheduleHide();
    }, true);
    this.registerDomEvent(doc, 'pointerout', e => {
      if (!e.relatedTarget) this.resetDocumentHover(doc);
    }, true);
    this.registerDomEvent(doc, 'selectionchange', () => this.onSelectionChange(doc));
    this.registerDomEvent(doc, 'pointerup', e => {
      const pointer = this.pdfSelectionPointer;
      if (pointer?.doc !== doc || pointer.id !== e.pointerId) return;
      this.pdfSelectionPointer = null;
      this.scheduleSelectionTools(doc);
    }, true);
    this.registerDomEvent(doc, 'pointercancel', e => {
      if (this.pdfSelectionPointer?.doc === doc && this.pdfSelectionPointer.id === e.pointerId) {
        this.pdfSelectionPointer = null;
        this.closeSelectionTools();
      }
    }, true);
    this.registerDomEvent(doc, 'mouseup', () => {
      const sel = doc.getSelection();
      if (!sel || sel.isCollapsed) return;
      if (this.result && !this.card?.hidden && (this.result.contains(sel.anchorNode) || this.source.contains(sel.anchorNode))) {
        clearTimeout(this._revTimer);
        this._revTimer = setTimeout(() => this.onReverseSelect(), 30);
        return;
      }
    });
  }

  resetDocumentHover(doc) {
    if (this.drag?.doc === doc) this.endDrag();
    if (this.resize?.doc === doc) this.endResize();
    if (this.pdfSelectionPointer?.doc === doc) this.pdfSelectionPointer = null;
    this.closeSelectionTools(doc);
    if (this.markTools?.el.ownerDocument === doc || this.pendingMarkTools?.page.ownerDocument === doc
      || this.markPointer?.page.ownerDocument === doc) this.closeMarkTools();
    if (this.hoverCandidate?.page.ownerDocument === doc) this.cancelHoverCandidate();
    if (!this.pinned && this.active?.page.ownerDocument === doc) this.hide();
  }

  findNearbyMark(page, leaf, x, y, items) {
    const box = pdfPageContentRect(page);
    const rotation = leaf.view.viewer?.child?.pdfViewer?.pdfViewer?.pagesRotation || 0;
    const filePath = leaf.view.file.path;
    const pageNumber = Number(page.dataset.pageNumber);
    let hit = null;
    let bestDistance = 11 * 11;
    let bestArea = Infinity;
    for (const mark of items) {
      if (mark.page !== pageNumber || !mark.id) continue;
      for (const original of mark.rects || []) {
        const r = rotateMarkRect(original, rotation);
        const left = box.left + box.width * r.left / 100;
        const right = left + box.width * r.width / 100;
        const top = box.top + box.height * r.top / 100;
        const bottom = top + box.height * r.height / 100;
        const distance = Math.max(left - x, 0, x - right) ** 2 + Math.max(top - y, 0, y - bottom) ** 2;
        const area = (right - left) * (bottom - top);
        if (distance > bestDistance || (distance === bestDistance && area >= bestArea)) continue;
        bestDistance = distance;
        bestArea = area;
        hit = {mark, page, leaf, filePath, x, top, bottom};
      }
    }
    return hit;
  }

  getEmbeddedMarkIndex(page, leaf) {
    const app = leaf.view.viewer?.child?.pdfViewer;
    const pdf = app?.pdfDocument;
    const state = this.liveMarkupViews?.get(leaf.view);
    const live = state?.pdf === pdf && state ? state.marks : null;
    const number = Number(page.dataset.pageNumber);
    const pdfPage = app?.pdfViewer?.getPageView(number - 1)?.pdfPage;
    if (!pdf || !pdfPage) return [];
    let index = this.embeddedMarks.get(pdf);
    if (!index) {
      index = {checkedPages: new Set(), marks: [], load: null};
      this.embeddedMarks.set(pdf, index);
    }
    if (!index.checkedPages.has(number) && !index.load) {
      index.checkedPages.add(number);
      const file = leaf.view.file;
      pdfPage.getAnnotations({intent: 'display'}).then(annotations => {
        if (!annotations.some(annotation =>
          ['Highlight', 'Underline', 'Squiggly', 'StrikeOut'].includes(annotation.subtype))) return;
        index.load ||= this.readPdfBytes(file).then(readTextMarkup).then(marks => {
          index.marks = marks;
        }).catch(err => {
          index.load = null;
          index.checkedPages.clear();
          throw err;
        });
        return index.load;
      }).then(() => {
        if (this._unloading || !page.isConnected
          || leaf.view.file !== file || leaf.view.viewer?.child?.pdfViewer?.pdfDocument !== pdf || !index.marks.length) return;
        this.refreshSelectionTools?.(page);
        const pointer = this.markPointer;
        if (pointer?.page === page) this.hoverExistingMark(page, leaf, pointer);
      }).catch(err => {
        console.warn('[pdf-hover-translator] read embedded marks failed', err);
      });
    }
    return live ? [...index.marks.filter(mark => !live.has(mark.id)), ...live.values()] : index.marks;
  }

  hoverExistingMark(page, leaf, pointer) {
    const {x, y} = pointer;
    const tracked = this.settings.highlights[leaf.view.file.path] || [];
    const embedded = this.getEmbeddedMarkIndex(page, leaf);
    const hit = this.findNearbyMark(page, leaf, x, y, [
      ...tracked, ...embedded.filter(mark => !tracked.some(saved => saved.id === mark.id)),
    ]);
    if (!hit) {
      this.scheduleMarkToolsClose();
      return false;
    }
    clearTimeout(this.markToolsCloseTimer);
    this.markToolsCloseTimer = null;
    const current = this.markTools?.target;
    const pending = this.pendingMarkTools;
    if (current?.page === hit.page && current.mark.id === hit.mark.id) {
      clearTimeout(this.markToolsOpenTimer);
      this.pendingMarkTools = null;
      return true;
    }
    if (pending?.page === hit.page && pending.mark.id === hit.mark.id) return true;
    clearTimeout(this.markToolsOpenTimer);
    this.pendingMarkTools = hit;
    this.markToolsOpenTimer = setTimeout(() => {
      this.closeMarkTools(false);
      if (hit.page.isConnected) this.showMarkTools(hit);
    }, 140);
    return true;
  }

  scheduleMarkToolsClose() {
    clearTimeout(this.markToolsOpenTimer);
    this.pendingMarkTools = null;
    if (!this.markTools || this.markTools?.el.matches(':focus-within') || this.markToolsCloseTimer) return;
    this.markToolsCloseTimer = setTimeout(() => this.closeMarkTools(false), 300);
  }

  closeMarkTools(resetPointer = true) {
    clearTimeout(this.markToolsOpenTimer);
    clearTimeout(this.markToolsCloseTimer);
    this.markToolsCloseTimer = null;
    if (resetPointer) this.markPointer = null;
    this.pendingMarkTools = null;
    this.markTools?.el.remove();
    this.markTools = null;
  }

  showMarkTools(target) {
    const doc = target.page.ownerDocument;
    const el = doc.createElement('div');
    el.className = 'pdf-hover-mark-tools';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', '编辑 PDF 标记');
    const keepOpen = () => {
      clearTimeout(this.markToolsCloseTimer);
      this.markToolsCloseTimer = null;
    };
    el.addEventListener('pointerenter', keepOpen);
    el.addEventListener('focusin', keepOpen);
    el.addEventListener('pointerleave', () => this.scheduleMarkToolsClose());
    el.addEventListener('focusout', e => {
      if (!el.contains(e.relatedTarget) && !el.matches(':hover')) this.scheduleMarkToolsClose();
    });
    this.markTools = {el, target};
    doc.body.appendChild(el);
    this.renderMarkTools(this.markTools);
  }

  renderMarkTools(tools) {
    const {el, target} = tools;
    const {mark, page} = target;
    const doc = el.ownerDocument;
    el.replaceChildren();
    this.renderPalette(el, mark.color || DEFAULT_SETTINGS.markColor,
      color => this.applyMarkToolAction(tools, {color}));
    const row = el.appendChild(doc.createElement('div'));
    row.className = 'pdf-hover-mark-tools-row';
    for (const [style, label] of Object.entries(MARK_STYLES)) {
      const button = row.appendChild(doc.createElement('button'));
      button.type = 'button';
      button.className = 'pdf-hover-style-btn';
      button.dataset.mode = style;
      button.textContent = label;
      const active = markStyle(mark.style) === style;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
      button.addEventListener('pointerdown', e => e.preventDefault());
      button.onclick = () => this.applyMarkToolAction(tools, {style});
    }
    const note = row.appendChild(doc.createElement('button'));
    note.type = 'button';
    note.className = 'pdf-hover-style-btn pdf-hover-mark-note';
    note.textContent = mark.note ? '编辑笔记' : '添加笔记';
    note.addEventListener('pointerdown', e => e.preventDefault());
    note.onclick = () => {
      this.closeMarkTools();
      this.openNoteEditor(mark, target.filePath, 'mark');
    };
    const trash = row.appendChild(doc.createElement('button'));
    trash.type = 'button';
    trash.className = 'pdf-hover-style-btn pdf-hover-mark-trash';
    trash.title = '删除此标记';
    trash.setAttribute('aria-label', trash.title);
    trash.addEventListener('pointerdown', e => e.preventDefault());
    setIcon(trash, 'trash-2');
    trash.onclick = () => this.applyMarkToolAction(tools, null);

    // Keep the panel anchored while the pointer crosses the gap to its controls.
    const win = doc.defaultView;
    const viewport = page.closest('.pdf-viewer-container')?.getBoundingClientRect();
    const width = el.offsetWidth, height = el.offsetHeight;
    const above = target.top - height - 5;
    const y = above >= Math.max(6, viewport?.top ?? 0) ? above : target.bottom + 5;
    el.style.left = `${Math.max(6, Math.min(target.x - 24, win.innerWidth - width - 6))}px`;
    el.style.top = `${Math.max(6, Math.min(y, win.innerHeight - height - 6))}px`;
  }

  async applyMarkToolAction(tools, changes) {
    if (tools.busy) return;
    const {target, el} = tools;
    const {mark, filePath} = target;
    if (changes && Object.entries(changes).every(([key, value]) => mark[key] === value)) return;
    tools.busy = true;
    el.setAttribute('aria-busy', 'true');
    for (const button of el.querySelectorAll('button')) button.disabled = true;
    try {
      if (!changes) {
        await this.deleteHighlights(filePath, [mark.id]);
        if (this.markTools === tools) this.closeMarkTools();
        new Notice('已删除此标记');
        return;
      }
      target.mark = await this.updateHighlight(filePath, mark, changes);
      if (this.markTools === tools) {
        for (const button of el.querySelectorAll('[data-color], [data-mode]')) {
          const active = button.dataset.mode
            ? button.dataset.mode === markStyle(target.mark.style)
            : button.dataset.color === (target.mark.color || DEFAULT_SETTINGS.markColor);
          button.classList.toggle('is-active', active);
          button.setAttribute('aria-pressed', String(active));
        }
      }
    } catch (err) {
      new Notice(`标记${changes ? '更新' : '删除'}失败：${err.message || err}`);
    } finally {
      tools.busy = false;
      el.removeAttribute('aria-busy');
      for (const button of el.querySelectorAll('button')) button.disabled = false;
    }
  }

  updateHighlight(filePath, mark, changes) {
    return this.queuePdfWrite(filePath, async () => {
      if (mark.foreign) {
        const file = this.getVaultPdfFile(filePath);
        if (!file) throw new Error('找不到对应的 PDF 文件');
        const input = await this.readPdfBytes(file);
        const {bytes, mark: updated} = await updateForeignMarkup(input, mark, changes);
        await this.writePdfBytes(file, bytes);
        this.updateEmbeddedMarkIndex(filePath, [mark.id], updated);
        return updated;
      }
      const list = this.settings.highlights[filePath] || [];
      const current = list.find(item => item.id === mark.id) || (mark.embedded ? mark : null);
      if (!current) throw new Error('此标记已删除');
      if (Object.entries(changes).every(([key, value]) => (current[key] ?? '') === value)) return current;
      const updated = {...current, ...changes};
      await this._persistMarkToPdf(filePath, updated, current.embedded);
      this.settings.highlights[filePath] = [...list.filter(item => item.id !== mark.id), updated];
      this.updateEmbeddedMarkIndex(filePath, [mark.id], updated);
      this.paintFileMarks(filePath);
      await this.saveData(this.settings);
      return updated;
    });
  }

  updateEmbeddedMarkIndex(filePath, ids, updated) {
    for (const leaf of this.app.workspace.getLeavesOfType('pdf')) {
      if (leaf.view.file?.path !== filePath) continue;
      const pdf = leaf.view.viewer?.child?.pdfViewer?.pdfDocument;
      const index = this.embeddedMarks.get(pdf);
      if (!index) continue;
      index.marks = index.marks.filter(mark => !ids.includes(mark.id));
      if (updated) index.marks.push(updated);
    }
  }

  deleteHighlights(filePath, ids) {
    return this.queuePdfWrite(filePath, async () => {
      const removed = await this._eraseMarksFromPdf(filePath, ids);
      return this.finishHighlightDeletion(filePath, ids, removed);
    });
  }

  async finishHighlightDeletion(filePath, ids, removed) {
    const list = this.settings.highlights[filePath] || [];
    const remaining = list.filter(mark => !ids.includes(mark.id));
    if (remaining.length) this.settings.highlights[filePath] = remaining;
    else delete this.settings.highlights[filePath];
    this.updateEmbeddedMarkIndex(filePath, ids);
    this.paintFileMarks(filePath);
    if (remaining.length !== list.length) await this.saveData(this.settings);
    return removed;
  }

  getPdfSelectionContext(sel) {
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const enclosingPage = node => (node?.nodeType === 1 ? node : node?.parentElement)
      ?.closest('.page[data-page-number]');
    const startPage = enclosingPage(range.startContainer);
    const endPage = enclosingPage(range.endContainer);
    if (!startPage || !endPage) return null;
    const leaf = this.app.workspace.getLeavesOfType('pdf').find(({view}) =>
      view.containerEl?.contains(startPage) && view.containerEl.contains(endPage));
    if (!leaf?.view.file) return null;

    const doc = startPage.ownerDocument;
    const {START_TO_START, END_TO_END} = doc.defaultView.Range;
    const candidates = startPage === endPage ? [startPage] : Array.from(
      leaf.view.containerEl.querySelectorAll('.page[data-page-number]'),
    );
    const pages = [];
    for (const page of candidates) {
      const layer = page.querySelector('.textLayer');
      if (!layer || !range.intersectsNode(layer)) continue;
      const clipped = doc.createRange();
      clipped.selectNodeContents(layer);
      if (range.compareBoundaryPoints(START_TO_START, clipped) > 0) {
        clipped.setStart(range.startContainer, range.startOffset);
      }
      if (range.compareBoundaryPoints(END_TO_END, clipped) < 0) {
        clipped.setEnd(range.endContainer, range.endOffset);
      }
      const text = clipped.toString().trim();
      const bounds = pdfPageContentRect(page);
      if (!text || !bounds.width || !bounds.height) continue;
      const screenRects = [];
      const selRects = [];
      const sources = [];
      const seen = new Set();
      for (const {rect, span} of selectedTextRects(layer, clipped)) {
        const left = Math.max(rect.left, bounds.left);
        const top = Math.max(rect.top, bounds.top);
        const right = Math.min(rect.right, bounds.right);
        const bottom = Math.min(rect.bottom, bounds.bottom);
        if (right - left < 1 || bottom - top < 1) continue;
        const key = [left, top, right, bottom].map(n => Math.round(n * 2)).join(',');
        if (seen.has(key)) continue;
        seen.add(key);
        screenRects.push({left, top, right, bottom});
        sources.push(span ? {index: Number(span.dataset.idx), text: span.textContent} : null);
        selRects.push({
          left: (left - bounds.left) / bounds.width * 100,
          top: (top - bounds.top) / bounds.height * 100,
          width: (right - left) / bounds.width * 100,
          height: (bottom - top) / bounds.height * 100,
        });
      }
      if (selRects.length) pages.push({page, pageNumber: Number(page.dataset.pageNumber), text, selRects, screenRects, sources});
    }
    if (!pages.length) return null;
    const backward = sel.focusNode === range.startContainer && sel.focusOffset === range.startOffset;
    const anchor = backward ? pages[0] : pages.at(-1);
    return {
      doc,
      filePath: leaf.view.file.path,
      leaf,
      pages,
      range: range.cloneRange(),
      text: pages.map(page => page.text).join('\n\n'),
      anchorPage: anchor.page,
      anchorRect: backward ? anchor.screenRects[0] : anchor.screenRects.at(-1),
      rotation: ((leaf.view.viewer?.child?.pdfViewer?.pdfViewer?.pagesRotation || 0) % 360 + 360) % 360,
    };
  }

  findHighlightsForSelection(info) {
    const tracked = this.settings.highlights[info.filePath] || [];
    const found = new Map();
    for (const {page, pageNumber, selRects} of info.pages) {
      const embedded = this.getEmbeddedMarkIndex(page, info.leaf);
      for (const mark of [...tracked, ...embedded]) {
        if (!mark.id || found.has(mark.id) || mark.page !== pageNumber) continue;
        const overlap = mark.rects?.some(saved => {
          const rect = rotateMarkRect(saved, info.rotation);
          return selRects.some(selected => {
            const width = Math.min(rect.left + rect.width, selected.left + selected.width)
              - Math.max(rect.left, selected.left);
            const height = Math.min(rect.top + rect.height, selected.top + selected.height)
              - Math.max(rect.top, selected.top);
            return width > Math.min(rect.width, selected.width) * 0.15
              && height > Math.min(rect.height, selected.height) * 0.35;
          });
        });
        if (overlap) found.set(mark.id, mark);
      }
    }
    return [...found.values()];
  }

  closeSelectionTools(doc) {
    if (!doc || this.selectionToolsDoc === doc) {
      clearTimeout(this.selectionToolsTimer);
      this.selectionToolsDoc = null;
    }
    if (!doc || this.selectionTools?.info.doc === doc) {
      this.selectionTools?.el.remove();
      this.selectionTools = null;
    }
  }

  scheduleSelectionTools(doc) {
    this.closeSelectionTools(doc);
    if (doc.getSelection()?.isCollapsed !== false) return;
    clearTimeout(this.selectionToolsTimer);
    this.selectionToolsDoc = doc;
    this.selectionToolsTimer = setTimeout(() => {
      this.selectionToolsDoc = null;
      if (this._unloading || this.pdfSelectionPointer?.doc === doc) return;
      const info = this.getPdfSelectionContext(doc.getSelection());
      if (info && !this.pdfRefreshes.has(info.leaf.view)) this.showSelectionTools(info);
    }, 90);
  }

  showSelectionTools(info) {
    this.closeSelectionTools();
    this.closeMarkTools();
    this.cancelHoverCandidate();
    if (!this.pinned) this.hide();
    const el = info.doc.createElement('div');
    el.className = 'pdf-hover-selection-tools';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'PDF 选区工具');
    el.addEventListener('pointerdown', e => e.preventDefault());
    const tools = {el, info};
    const button = (label, action, parent = el) => {
      const btn = parent.appendChild(info.doc.createElement('button'));
      btn.type = 'button';
      btn.className = 'pdf-hover-style-btn';
      btn.textContent = label;
      btn.addEventListener('click', () => this.applySelectionToolAction(tools, action));
      return btn;
    };
    const split = el.appendChild(info.doc.createElement('div'));
    split.className = 'pdf-hover-selection-split';
    tools.markBtn = button('标记', 'mark', split);
    tools.colorsBtn = split.appendChild(info.doc.createElement('button'));
    tools.colorsBtn.type = 'button';
    tools.colorsBtn.className = 'pdf-hover-style-btn pdf-hover-selection-picker pdf-hover-selection-colors';
    tools.colorsBtn.setAttribute('aria-expanded', 'false');
    tools.colorsBtn.setAttribute('aria-controls', 'pdf-hover-selection-palette');
    const chip = tools.colorsBtn.appendChild(info.doc.createElement('span'));
    chip.className = 'pdf-hover-selection-chip';
    chip.setAttribute('aria-hidden', 'true');
    const arrow = tools.colorsBtn.appendChild(info.doc.createElement('span'));
    arrow.setAttribute('aria-hidden', 'true');
    setIcon(arrow, 'chevron-down');

    tools.styleOptions = el.appendChild(info.doc.createElement('div'));
    tools.styleOptions.className = 'pdf-hover-selection-style-options';
    tools.styleOptions.setAttribute('role', 'group');
    tools.styleOptions.setAttribute('aria-label', '标注样式');
    for (const style of Object.keys(MARK_STYLES)) {
      const option = tools.styleOptions.appendChild(info.doc.createElement('button'));
      option.type = 'button';
      option.className = 'pdf-hover-style-btn';
      addMarkStyleSymbol(option, style);
      option.addEventListener('click', async () => {
        try { await this.setMarkStyle(style); }
        catch (err) { new Notice(`标注样式保存失败：${err.message || err}`); }
      });
    }

    tools.noteBtn = button('笔记', 'note');
    tools.removeBtn = button('删除', 'delete');
    tools.removeBtn.classList.add('pdf-hover-selection-delete');
    tools.paletteEl = el.appendChild(info.doc.createElement('div'));
    tools.paletteEl.id = 'pdf-hover-selection-palette';
    tools.paletteEl.className = 'pdf-hover-selection-palette';
    tools.paletteEl.hidden = true;
    const showColors = open => {
      if (open) {
        tools.paletteEl.replaceChildren();
        this.renderPalette(tools.paletteEl);
      }
      tools.paletteEl.hidden = !open;
      tools.colorsBtn.setAttribute('aria-expanded', String(open));
      this.refreshSelectionTools();
    };
    tools.colorsBtn.onclick = () => showColors(tools.paletteEl.hidden);
    tools.paletteEl.addEventListener('click', event => {
      if (event.target.closest?.('.pdf-hover-swatch')) showColors(false);
    });
    this.selectionTools = tools;
    info.doc.body.appendChild(el);
    this.refreshSelectionTools();
  }

  refreshSelectionTools(page) {
    const tools = this.selectionTools;
    if (!tools || tools.busy || (page && !tools.info.pages.some(group => group.page === page))) return;
    const {info, el} = tools;
    if (!info.anchorPage.isConnected) { this.closeSelectionTools(); return; }
    const hits = this.findHighlightsForSelection(info);
    const style = this.currentMarkStyle();
    tools.markBtn.textContent = MARK_STYLES[style];
    tools.markBtn.title = '用当前样式和颜色添加标记';
    for (const option of tools.styleOptions.querySelectorAll('[data-mark-style]')) {
      option.setAttribute('aria-pressed', String(option.dataset.markStyle === style));
    }
    const color = this.settings.markColor || DEFAULT_SETTINGS.markColor;
    const name = this.settings.colorPresets?.find(preset => preset.value === color)?.name || color;
    tools.colorsBtn.title = `选择标注颜色（当前：${name}）`;
    tools.colorsBtn.setAttribute('aria-label', tools.colorsBtn.title);
    tools.colorsBtn.style.setProperty('--pdf-hover-selection-color', color);
    tools.noteBtn.textContent = hits.length === 1 && hits[0].note ? '编辑笔记' : '笔记';
    tools.removeBtn.hidden = hits.length === 0;
    tools.removeBtn.title = `删除选区内的 ${hits.length} 处标记`;
    const win = info.doc.defaultView;
    const viewport = info.anchorPage.closest('.pdf-viewer-container')?.getBoundingClientRect();
    const anchor = info.anchorRect;
    const above = anchor.top - el.offsetHeight - 5;
    const y = above >= Math.max(6, viewport?.top || 0) ? above : anchor.bottom + 5;
    el.style.left = `${Math.max(6, Math.min(anchor.left, win.innerWidth - el.offsetWidth - 6))}px`;
    el.style.top = `${Math.max(6, Math.min(y, win.innerHeight - el.offsetHeight - 6))}px`;
  }

  marksForPdfSelection(info, style = this.currentMarkStyle()) {
    const color = this.settings.markColor || DEFAULT_SETTINGS.markColor;
    const viewer = info.leaf?.view?.viewer?.child?.pdfViewer?.pdfViewer;
    return Promise.all(info.pages.map(async ({pageNumber, text, selRects, sources}) => {
      const rects = selRects.map(rect => ({...rotateMarkRect(rect, (360 - info.rotation) % 360)}));
      const pdfPage = viewer?.getPageView?.(pageNumber - 1)?.pdfPage;
      const viewport = pdfPage?.getViewport({scale: 1});
      const metrics = [];
      if (viewport && sources?.some(Boolean)) {
        // Browser text selections use a fallback font that can extend well below the PDF baseline.
        const content = await pdfPage.getTextContent().catch(() => null);
        if (content) {
          rects.forEach((rect, index) => {
            const source = sources[index];
            const item = content.items[source?.index];
            if (!item?.transform || !item.str || normalizeText(item.str) !== normalizeText(source.text)) return;
            const [a, b, c, d, x, y] = item.transform;
            const [left, baseline] = viewport.convertToViewportPoint(x, y);
            const [right, endBaseline] = viewport.convertToViewportPoint(x + a, y + b);
            if (right <= left || Math.abs(endBaseline - baseline) > (right - left) * 0.1) return;
            const [, emTop] = viewport.convertToViewportPoint(x + c, y + d);
            const em = Math.abs(baseline - emTop) * 100 / viewport.height;
            if (!em) return;
            const base = baseline * 100 / viewport.height;
            metrics[index] = {baseline: base, em};
            const underlineY = base + em * 0.12;
            const fraction = (underlineY - rect.top) / rect.height;
            if (fraction >= 0 && fraction <= 1) rect.underline = fraction;
          });
        }
      }
      return {id: `pdf-hover-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        page: pageNumber, text, color, style,
        rects: viewport ? markupLineBands(rects, metrics, viewport.height / viewport.width) : rects,
        smoothHighlight: style === 'highlight', smoothLines: style !== 'highlight', embedded: false};
    }));
  }

  saveSelectionMarks(filePath, marks, note) {
    if (note !== undefined) marks = marks.map(mark => ({...mark, note}));
    return this.queuePdfWrite(filePath, async () => {
      await this.persistMarksToPdf(filePath, marks);
      const previous = this.settings.highlights[filePath] || [];
      this.settings.highlights[filePath] = [...previous, ...marks];
      this.paintFileMarks(filePath);
      await this.saveData(this.settings);
    });
  }

  clearPdfSelection(info) {
    const selection = info.doc.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (range.compareBoundaryPoints(info.doc.defaultView.Range.START_TO_START, info.range) === 0
      && range.compareBoundaryPoints(info.doc.defaultView.Range.END_TO_END, info.range) === 0) {
      selection.removeAllRanges();
    }
  }

  async applySelectionToolAction(tools, action) {
    if (tools.busy || this.selectionTools !== tools) return;
    const {info, el} = tools;
    if (!info.anchorPage.isConnected || info.leaf.view.file?.path !== info.filePath) {
      this.closeSelectionTools();
      return;
    }
    tools.busy = true;
    el.setAttribute('aria-busy', 'true');
    for (const button of el.querySelectorAll('button')) button.disabled = true;
    try {
      if (action === 'note') {
        const hits = this.findHighlightsForSelection(info);
        const marks = hits.length === 1 ? null : await this.marksForPdfSelection(info);
        if (this.selectionTools !== tools || info.leaf.view.file?.path !== info.filePath) return;
        this.closeSelectionTools();
        this.clearPdfSelection(info);
        if (marks) this.openNoteEditor({...marks[0], text: info.text}, info.filePath, 'mark', marks);
        else this.openNoteEditor(hits[0], info.filePath, 'mark');
      } else if (action === 'delete') {
        if (!await this.removeSelectedPdfMarks(info)) new Notice('选区内没有可删除的标记');
      } else {
        await this.saveSelectionMarks(info.filePath, await this.marksForPdfSelection(info));
        this.clearPdfSelection(info);
        new Notice('标记已写入 PDF');
      }
      if (this.selectionTools === tools) this.closeSelectionTools();
    } catch (err) {
      new Notice(`PDF 标记${action === 'delete' ? '删除' : '保存'}失败：${err.message || err}`);
    } finally {
      tools.busy = false;
      el.removeAttribute('aria-busy');
      for (const button of el.querySelectorAll('button')) button.disabled = false;
    }
  }

  async removeSelectedPdfMarks(info) {
    const hits = this.findHighlightsForSelection(info);
    if (!hits.length) return false;
    await this.deleteHighlights(info.filePath, hits.map(mark => mark.id));
    this.clearPdfSelection(info);
    new Notice(`已删除 ${hits.length} 处 PDF 标记`);
    return true;
  }

  async removeHighlightsByPdfSelection() {
    const doc = this.selectionTools?.info.doc
      || this.app.workspace.activeLeaf?.containerEl?.ownerDocument || document;
    const sel = doc.getSelection();
    const info = this.getPdfSelectionContext(sel);
    if (!info) return false;
    try {
      return await this.removeSelectedPdfMarks(info);
    } catch (err) {
      new Notice('从 PDF 删除标记失败：' + (err.message || err));
      return false;
    }
  }

  onSelectionChange(doc) {
    const sel = doc.getSelection();
    if (!sel || sel.isCollapsed || this.card?.hidden !== false || this.result?.ownerDocument !== doc
      || !(this.result.contains(sel.anchorNode) || this.source.contains(sel.anchorNode))) {
      if (this.pdfSelectionPointer?.doc !== doc) this.scheduleSelectionTools(doc);
      return;
    }
    this.closeSelectionTools(doc);
    clearTimeout(this._revTimer);
    this._revTimer = setTimeout(() => this.onReverseSelect(), 40);
  }

  onPointerMove(e) {
    if (this.drag || this.resize) {
      const interaction = this.drag || this.resize;
      if ((e.buttons & 1) && e.target.ownerDocument === interaction.doc) return;
      this.endDrag();
      this.endResize();
    }
    if (e.target?.closest?.('.pdf-hover-selection-tools')
      || (this.selectionTools && this.selectionTools.info.doc === e.target?.ownerDocument)) {
      this.cancelHoverCandidate();
      return;
    }
    if (e.target?.closest?.('.pdf-hover-mark-tools')) {
      this.markPointer = null;
      clearTimeout(this.markToolsOpenTimer);
      this.pendingMarkTools = null;
      clearTimeout(this.markToolsCloseTimer);
      this.markToolsCloseTimer = null;
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
      return;
    }
    if (e.target?.closest?.('.pdf-hover-card, .pdf-hover-sticker, .modal-container')) {
      this.markPointer = null;
      this.scheduleMarkToolsClose();
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
      this.cancelHoverCandidate();
      return;
    }
    if (e.buttons || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.pointerType === 'touch') {
      this.closeMarkTools();
      this.cancelHoverCandidate();
      if (!this.pinned) this.hide();
      return;
    }

    const page = e.target?.closest?.('.page[data-page-number]');
    const leaf = page && this.app.workspace.getLeavesOfType('pdf').find(l => l.view.containerEl.contains(page));
    if (leaf && this.pdfRefreshes.has(leaf.view)) {
      this.cancelHoverCandidate();
      return;
    }
    let marked = false;
    if (page && leaf?.view.file) {
      this.markPointer = {x: e.clientX, y: e.clientY, page};
      marked = this.hoverExistingMark(page, leaf, this.markPointer);
    } else {
      this.markPointer = null;
      this.scheduleMarkToolsClose();
    }
    if (!this.settings.enabled) return;
    if (!page || !leaf?.view.file || !(marked || e.target.closest(
      '.textLayer, .highlightAnnotation, .underlineAnnotation, .squigglyAnnotation, .strikeoutAnnotation',
    ))) {
      this.scheduleHide();
      return;
    }
    if (this.lockedContext) {
      if (this.lockedContext.leaf === leaf && this.lockedContext.filePath === leaf.view.file.path) return;
      this.unlockContent();
    }
    const selection = page.ownerDocument.getSelection();
    if (!marked && selection?.rangeCount && !selection.isCollapsed && page.contains(selection.anchorNode)
      && Array.from(selection.getRangeAt(0).getClientRects()).some(rect => e.clientX >= rect.left && e.clientX <= rect.right
        && e.clientY >= rect.top && e.clientY <= rect.bottom)) {
      this.scheduleHide();
      return;
    }
    clearTimeout(this.leaveTimer);
    this.leaveTimer = null;
    const r = pdfPageContentRect(page);
    if (!r.width || !r.height) return;
    const point = {
      x: (e.clientX - r.left) / r.width,
      y: (e.clientY - r.top) / r.height,
    };
    // While reverse-preview is on, use a looser hit box so tiny mouse moves don't kill it.
    if (this.active?.page === page && !this.active.translationFailed && !this.card?.hidden) {
      const stay = this.reversePreview
        ? this.hitLoose(this.active.block, point, this.active.size)
        : this.hit(this.active.block, point, this.active.size);
      if (stay) {
        this.cancelHoverCandidate();
        return;
      }
    }

    if (this.hoverCandidate?.page === page) {
      this.hoverCandidate.point = point;
      return;
    }
    this.cancelHoverCandidate();
    const seq = ++this.sequence;
    const candidate = {page, leaf, point, seq};
    this.hoverCandidate = candidate;
    this.timer = setTimeout(() => {
      this.activate(candidate).catch(err => {
        if (seq === this.sequence && err.name !== 'AbortError') this.showError(err.message);
      }).finally(() => {
        if (this.hoverCandidate === candidate) this.hoverCandidate = null;
      });
    }, this.settings.delay);
  }

  cancelHoverCandidate() {
    if (!this.hoverCandidate) return;
    clearTimeout(this.timer);
    this.hoverCandidate = null;
    ++this.sequence;
  }

  scheduleHide() {
    this.cancelHoverCandidate();
    if (this.pinned) return;
    if (!this.leaveTimer) this.leaveTimer = setTimeout(() => this.hide(), 250);
  }

  hit(block, point, size) {
    const x = point.x * size.width;
    const y = point.y * size.height;
    return block.lines.some(l =>
      x >= l.x - 2 && x <= l.x + l.w + 3 && y >= l.y - 2 && y <= l.y + l.h + 3);
  }

  /** Paragraph bounding-box hit — keeps reverse preview stable between lines. */
  hitLoose(block, point, size) {
    if (this.hit(block, point, size)) return true;
    const x = point.x * size.width;
    const y = point.y * size.height;
    const pad = Math.max(10, (block.h || 12) * 0.35);
    return x >= block.x - pad && x <= block.x + block.w + pad
      && y >= block.y - pad && y <= block.y + block.h + pad;
  }

  async getPageData(page, leaf) {
    const child = leaf.view.viewer?.child;
    const pdf = child?.pdfViewer?.pdfDocument;
    if (!pdf) throw new Error('PDF 尚未加载完成，请稍后悬停。');
    const number = Number(page.dataset.pageNumber);
    let pages = this.pageCache.get(pdf);
    if (!pages) {
      pages = new Map();
      this.pageCache.set(pdf, pages);
    }
    if (!pages.has(number)) {
      pages.set(number, (async () => {
        const p = await pdf.getPage(number);
        const viewport = p.getViewport({scale: 1});
        const t = await p.getTextContent();
        return {
          blocks: paragraphsFromItems(t.items, viewport),
          size: {width: viewport.width, height: viewport.height},
        };
      })().catch(err => {
        pages.delete(number);
        throw err;
      }));
    }
    return pages.get(number);
  }

  cacheKey(blockText, settings) {
    return JSON.stringify([
      settings.translationProvider,
      settings.model,
      settings.sourceLanguage,
      settings.targetLanguage,
      settings.customPrompt,
      blockText,
    ]);
  }

  async activate({page, leaf, seq}) {
    if (!this.settings.enabled) return;
    const data = await this.getPageData(page, leaf);
    const candidate = this.hoverCandidate;
    if (!this.settings.enabled || candidate?.seq !== seq || !page.isConnected || this.pdfRefreshes.has(leaf.view) || this.lockedContext) return;
    const {point} = candidate;
    this.hoverCandidate = null;
    const block = data.blocks.find(b => this.hit(b, point, data.size));
    if (!block || !/\p{L}/u.test(block.text) || block.text.length < 3) {
      this.scheduleHide();
      return;
    }

    // New paragraph → drop reverse preview; same paragraph → keep it.
    const sameParagraph = this.active?.page === page && this.active?.block?.text === block.text;
    if (this.reversePreview && !sameParagraph) this.clearReversePreview();

    this.controller?.abort();
    this.active = {
      page,
      block,
      size: data.size,
      hoverX: point.x,
      filePath: leaf.view.file.path,
      pageNumber: Number(page.dataset.pageNumber),
      leaf,
    };
    const activeContext = this.active;
    this.markBlock();
    this.ensureCard(this.externalWindowDoc || page.ownerDocument);
    this.clearTextHits();
    this.translationText = '';
    this.source.textContent = block.text;
    this.syncSourceVisibility();
    if (this.settings.autoPin && !this.pinned) this.setPinned(true);
    this.card.hidden = false;
    this.applyChrome();
    this.position();
    this.paintPermanentForPage(page, leaf.view.file.path, Number(page.dataset.pageNumber), true,
      leaf.view.viewer?.child?.pdfViewer?.pdfViewer?.pagesRotation);

    if (block.text.length > this.settings.maxChars) {
      this.result.textContent = '这一段超过翻译长度限制。';
      return;
    }

    const llm = this.app.plugins?.plugins?.['llm-translator'];
    const translator = llm?.translator;
    const settings = llm?.settings;
    if (typeof translator?.translate !== 'function' || !settings || typeof settings !== 'object') {
      activeContext.translationFailed = true;
      this.showError('请先开启 LLM Translator 插件。');
      return;
    }

    const key = this.cacheKey(block.text, settings);
    if (this.cache.has(key)) {
      this.translationText = this.cache.get(key);
      this.result.textContent = this.translationText;
      this.position();
      return;
    }

    this.result.textContent = '正在翻译整段…';
    this.position();
    const controller = new AbortController();
    this.controller = controller;
    const timeout = AbortSignal.timeout(90000);
    try {
      const translated = await translator.translate({
        text: block.text,
        sourceLanguage: settings.sourceLanguage,
        targetLanguage: settings.targetLanguage,
        signal: AbortSignal.any([controller.signal, timeout]),
      });
      if (this.active !== activeContext || controller.signal.aborted) return;
      if (timeout.aborted) throw timeout.reason;
      this.cache.set(key, translated.translatedText);
      if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value);
      this.translationText = translated.translatedText;
      this.result.textContent = this.translationText;
      this.position();
    } catch (err) {
      if (this.active !== activeContext || controller.signal.aborted) return;
      activeContext.translationFailed = true;
      this.showError(timeout.aborted ? '请求超时，重新悬停可重试。' : err.message);
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }

  onReverseSelect() {
    if (!this.result || this.card?.hidden) return;
    if (!this.active?.block) {
      new Notice('请先悬停出一段译文，再在译文中划选中文');
      return;
    }
    const zh = this.translationText || '';
    if (!zh) return;
    const enSelection = selectionOffsetsInNode(this.source);
    const sel = enSelection || selectionOffsetsInNode(this.result);
    if (!sel) return;
    this.clearTextHits();
    let zhRange;
    let mapped;
    if (enSelection) {
      mapped = [sel.start, sel.end];
      zhRange = mapSentenceRange(this.active.block.text, zh, sel.start, sel.end, true);
      if (zhRange) this.paintTextHit(this.result, ...zhRange, 'pdf-hover-target');
    } else {
      mapped = mapSelectionToSource(this.active.block.text, zh, sel.start, sel.end);
      zhRange = [sel.start, sel.end];
    }
    if (!mapped) mapped = [0, this.active.block.text.length];
    let [srcStart, srcEnd] = mapped;
    if (srcEnd <= srcStart) {
      srcStart = 0;
      srcEnd = this.active.block.text.length;
    }

    let rects = sourceOffsetsToRects(this.active.block, this.active.size, srcStart, srcEnd);
    if (!rects.length) {
      rects = (this.active.block.lines || []).map(l => lineToRect(l, this.active.size));
    }
    if (!rects.length) {
      new Notice('未能定位到 PDF 坐标，请换一段再试');
      return;
    }

    if (!this.pinned) this.setPinned(true);

    const pageEl = this.resolveActivePage();
    this.reversePreview = {
      filePath: this.active.filePath,
      page: this.active.pageNumber,
      pageEl,
      text: this.active.block.text.slice(srcStart, srcEnd),
      zh: zhRange ? zh.slice(...zhRange) : zh,
      zhStart: zhRange?.[0],
      zhEnd: zhRange?.[1],
      direction: enSelection ? 'source' : 'translation',
      srcStart,
      srcEnd,
      rects,
    };
    if (!enSelection) this.paintSourceHit(srcStart, srcEnd);
    const painted = this.paintReversePreview();
    this.syncPinUi();
    this.updateFooter();
    if (!this._revNoticeQuiet) {
      this._revNoticeQuiet = true;
      new Notice(painted ? '已按句联动中英对照，可标记或保存译文贴纸' : '已联动对照；请保持 PDF 标签页打开', 2200);
      setTimeout(() => { this._revNoticeQuiet = false; }, 2300);
    }
  }

  paintSourceHit(start, end) {
    this.paintTextHit(this.source, start, end, 'pdf-hover-source');
  }

  clearTextHits() {
    for (const doc of this.docs) {
      if (!doc.defaultView || doc.defaultView.closed) { this.docs.delete(doc); continue; }
      doc.defaultView.CSS?.highlights?.delete('pdf-hover-source');
      doc.defaultView.CSS?.highlights?.delete('pdf-hover-target');
    }
  }

  paintTextHit(root, start, end, name) {
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    if (!win.CSS?.highlights || !win.Highlight) return;
    const walker = doc.createTreeWalker(root, 4);
    const range = doc.createRange();
    let offset = 0, found = false, node;
    while ((node = walker.nextNode())) {
      const next = offset + node.textContent.length;
      if (!found && start < next) { range.setStart(node, Math.max(0, start - offset)); found = true; }
      if (found && end <= next) { range.setEnd(node, Math.max(0, end - offset)); break; }
      offset = next;
    }
    if (!found || !node) return;
    win.CSS.highlights.set(name, new win.Highlight(range));
    const box = range.getBoundingClientRect(), visible = root.getBoundingClientRect();
    if (box.top < visible.top || box.bottom > visible.bottom) root.scrollTop += box.top - visible.top - 8;
  }

  resolveActivePage() {
    if (this.reversePreview?.pageEl?.isConnected) return this.reversePreview.pageEl;
    if (!this.active) return null;
    if (this.active.page?.isConnected) return this.active.page;
    const leaf = this.active.leaf
      || this.app.workspace.getLeavesOfType('pdf').find(l => l.view?.file?.path === this.active.filePath);
    const page = leaf?.view?.containerEl?.querySelector?.(
      `.page[data-page-number="${this.active.pageNumber}"]`,
    );
    if (page) this.active.page = page;
    return page || null;
  }

  paintReversePreview() {
    this.reverseLayer?.remove();
    this.reverseLayer = null;
    if (!this.reversePreview) return false;
    const page = this.resolveActivePage();
    if (!page) return false;
    this.reversePreview.pageEl = page;

    const cs = page.ownerDocument.defaultView.getComputedStyle(page);
    if (cs.position === 'static') page.classList.add('pdf-hover-relative-page');

    const layer = page.ownerDocument.createElement('div');
    layer.className = 'pdf-hover-reverse-layer';
    layer.setAttribute('data-pdf-hover-reverse', '1');
    const mode = this.currentMarkStyle();
    const previewColor = this.settings.markColor || DEFAULT_SETTINGS.markColor;
    const previewStyle = colorStyle(previewColor, mode, 0.32);
    for (const r of this.reversePreview.rects) {
      const el = layer.appendChild(page.ownerDocument.createElement('div'));
      el.className = `pdf-hover-reverse-mark is-${mode}`;
      Object.assign(el.style, previewStyle, {
        left: `${r.left}%`,
        top: `${r.top}%`,
        width: `${Math.max(r.width, 0.5)}%`,
        height: `${Math.max(r.height, 0.45)}%`,
      });
    }
    // Topmost inside the page box.
    page.appendChild(layer);
    this.reverseLayer = layer;
    // Avoid a second underline from the whole-paragraph hover outline under this selection.
    this.mark?.remove();
    return true;
  }

  clearReversePreview() {
    this.clearTextHits();
    this.reversePreview = null;
    this.reverseLayer?.remove();
    this.reverseLayer = null;
    if (this.source && this.active?.block?.text != null) {
      this.source.textContent = this.active.block.text;
    }
    this.syncPinUi();
    this.updateFooter();
  }

  async togglePermanentFromReverse() {
    if (this._markBusy) return;
    this._markBusy = true;
    try { return await this._togglePermanentFromReverse(); }
    finally { this._markBusy = false; }
  }

  async _togglePermanentFromReverse() {
    const preview = this.reversePreview;
    if (!preview) {
      new Notice('请先在译文里选中一段中文（反选预览出现后再按快捷键）');
      return;
    }
    const filePath = preview.filePath;
    const style = this.currentMarkStyle();
    const mark = {
      id: `pdf-hover-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      page: preview.page,
      text: preview.text,
      zh: preview.zh,
      color: this.settings.markColor || DEFAULT_SETTINGS.markColor,
      style,
      rects: preview.rects.map(rect => ({...rect})),
      smoothHighlight: style === 'highlight',
      smoothLines: style !== 'highlight',
      embedded: false,
    };
    try {
      const added = await this.queuePdfWrite(filePath, async () => {
        const list = this.settings.highlights[filePath] || [];
        const same = list.find(saved => saved.page === mark.page && saved.text === mark.text && saved.zh === mark.zh
          && saved.rects?.some(old => mark.rects.some(rect => rectsOverlapPct(old, rect))));
        if (same) {
          const removed = await this._eraseMarksFromPdf(filePath, [same.id]);
          await this.finishHighlightDeletion(filePath, [same.id], removed);
          return false;
        }
        await this._persistMarkToPdf(filePath, mark);
        this.settings.highlights[filePath] = [...list, mark];
        this.paintFileMarks(filePath);
        await this.saveData(this.settings);
        return true;
      });
      if (this.reversePreview === preview) this.clearReversePreview();
      new Notice(added ? '标记已写入 PDF。悬停在标记附近可编辑或删除' : '已删除该句标记');
    } catch (err) {
      new Notice('修改 PDF 标记失败：' + (err.message || err));
    }
  }

  async clearHighlightsForActiveFile() {
    const path = this.active?.filePath || this.app.workspace.getActiveFile()?.path;
    if (!path || !this.settings.highlights[path]?.length) {
      new Notice('当前 PDF 没有永久高亮');
      return;
    }
    try {
      await this.queuePdfWrite(path, async () => {
        const ids = (this.settings.highlights[path] || []).map(mark => mark.id).filter(Boolean);
        const removed = await this._eraseMarksFromPdf(path, ids);
        await this.finishHighlightDeletion(path, ids, removed);
      });
      new Notice('已清除该 PDF 文件中的全部插件标记');
    } catch (err) {
      new Notice('从 PDF 清除失败：' + (err.message || err));
    }
  }

  paintPermanentForPage(page, filePath, pageNumber, onlyIfStale = false, rotation = 0) {
    if (!page) return;
    let layer = page.querySelector(':scope > .pdf-hover-perm-layer');
    // Embedded marks live in the PDF file (visible in other readers); only overlay legacy ones.
    const items = (this.settings.highlights[filePath] || [])
      .filter(h => h.page === pageNumber && !h.embedded);
    if (!items.length) {
      layer?.remove();
      return;
    }

    // Signature avoids wiping/rebuilding marks on every zoom/layout tick.
    const sig = rotation + ':' + items.map(h =>
      `${h.id}|${h.color || ''}|${h.style || ''}|${(h.rects || []).map(r =>
        `${r.left},${r.top},${r.width},${r.height}`).join(';')}`
    ).join('||');
    if (onlyIfStale && layer?.dataset?.sig === sig && layer.childElementCount > 0) return;

    if (!layer) {
      layer = page.ownerDocument.createElement('div');
      layer.className = 'pdf-hover-perm-layer';
      const textLayer = page.querySelector('.textLayer');
      // Under textLayer: marks visible, English still selectable for unmark.
      if (textLayer?.parentElement === page) page.insertBefore(layer, textLayer);
      else page.appendChild(layer);
    } else {
      layer.replaceChildren();
    }
    layer.dataset.sig = sig;

    for (const item of items) {
      const mode = markStyle(item.style);
      const style = colorStyle(item.color || DEFAULT_SETTINGS.markColor, mode, 0.42);
      for (const rect of item.rects || []) {
        const r = rotateMarkRect(rect, rotation);
        const el = layer.appendChild(page.ownerDocument.createElement('div'));
        el.className = `pdf-hover-perm-mark is-${mode}`;
        el.dataset.highlightId = item.id || '';
        el.title = (item.zh ? `译文：${item.zh}\n` : '') + '选中这段英文后按 Alt+H 取消标记';
        Object.assign(el.style, style, {
          left: `${r.left}%`,
          top: `${r.top}%`,
          width: `${r.width}%`,
          height: `${r.height}%`,
        });
      }
    }
  }

  stickerContext() {
    if (!this.active || !this.translationText) {
      new Notice('请等译文完成后再保存贴纸或笔记');
      return null;
    }
    const selected = this.reversePreview;
    return {
      filePath: this.active.filePath,
      mark: {
        id: `pdf-hover-sticky-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        page: this.active.pageNumber,
        style: 'sticky',
        text: selected?.text || this.active.block.text,
        zh: selected?.zh || this.translationText,
        color: this.settings.markColor || DEFAULT_SETTINGS.markColor,
        rects: (selected?.rects || sourceOffsetsToRects(this.active.block, this.active.size, 0, this.active.block.text.length)).map(r => ({...r})),
        note: '',
        createdAt: new Date().toISOString(),
      },
    };
  }

  async createSticker() {
    if (this._stickerBusy) return;
    const context = this.stickerContext();
    if (!context) return;
    const list = this.settings.stickers[context.filePath] || [];
    const existing = list.find(h => h.page === context.mark.page && h.text === context.mark.text && h.zh === context.mark.zh);
    if (existing) { this.openNoteEditor(existing, context.filePath); return; }
    this._stickerBusy = true;
    try {
      await this.persistMarkToPdf(context.filePath, context.mark);
      (this.settings.stickers[context.filePath] ||= []).push(context.mark);
      await this.saveData(this.settings);
      this.paintFileMarks(context.filePath);
      new Notice('译文贴纸已保存，点击 PDF 页上的贴纸可展开并添加笔记');
    } catch (err) {
      new Notice('保存贴纸失败：' + (err.message || err));
    } finally { this._stickerBusy = false; }
  }

  openNoteEditor(mark, filePath, kind = 'sticker', selectionMarks = null) {
    if (!mark) {
      const context = this.stickerContext();
      if (!context) return;
      filePath = context.filePath;
      mark = (this.settings.stickers[filePath] || []).find(h => h.page === context.mark.page && h.text === context.mark.text && h.zh === context.mark.zh) || context.mark;
    }
    this.noteModal?.close();
    this.noteModal = new PdfNoteModal(this, filePath, mark, kind, selectionMarks);
    this.noteModal.open();
  }

  async saveStickerNote(filePath, mark, note) {
    return this.updateSticker(filePath, mark, {note});
  }

  updateSticker(filePath, mark, changes, mustExist = false) {
    // Serialize the whole read/merge/write, so a note opened before a drag cannot reset its position.
    return this.queuePdfWrite(`sticker:${filePath}`, async () => {
      const list = this.settings.stickers[filePath] ||= [];
      const index = list.findIndex(h => h.id === mark.id);
      if (mustExist && index < 0) throw new Error('贴纸已被删除');
      const updated = {...(index < 0 ? mark : list[index]), ...changes, updatedAt: new Date().toISOString()};
      await this.persistMarkToPdf(filePath, updated);
      if (index < 0) list.push(updated); else list[index] = updated;
      await this.saveData(this.settings);
      this.paintFileMarks(filePath);
    });
  }

  async deleteSticker(filePath, mark) {
    return this.queuePdfWrite(`sticker:${filePath}`, async () => {
      await this.queuePdfWrite(filePath, () => this._eraseMarksFromPdf(filePath, [mark.id]));
      this.settings.stickers[filePath] = (this.settings.stickers[filePath] || []).filter(h => h.id !== mark.id);
      await this.saveData(this.settings);
      this.paintFileMarks(filePath);
    });
  }

  bindStickerDrag(sticker, page, layer, item, filePath) {
    let suppressClick = false;
    sticker.addEventListener('click', event => {
      event.stopPropagation();
      if (suppressClick) { suppressClick = false; return; }
      this.openNoteEditor((this.settings.stickers[filePath] || []).find(h => h.id === item.id) || item, filePath);
    });
    sticker.addEventListener('pointerdown', event => {
      if (event.button !== 0 || layer.dataset.saving || this._stickerDragCancel) return;
      event.stopPropagation();
      event.preventDefault();
      suppressClick = false;
      const doc = page.ownerDocument;
      const start = sticker.getBoundingClientRect();
      const oldStyle = sticker.style.cssText;
      const wasPositioned = sticker.classList.contains('is-positioned');
      const restorePosition = () => {
        sticker.style.cssText = oldStyle;
        sticker.classList.toggle('is-positioned', wasPositioned);
      };
      let moved = false, position;
      layer.dataset.dragging = 'true';
      sticker.setPointerCapture(event.pointerId);
      const move = e => {
        if (e.pointerId !== event.pointerId) return;
        const dx = e.clientX - event.clientX, dy = e.clientY - event.clientY;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        const bounds = pdfPageContentRect(page);
        if (!bounds.width || !bounds.height) return;
        const box = sticker.getBoundingClientRect();
        position = {
          left: Math.max(0, Math.min(bounds.width - box.width, start.left + dx - bounds.left)) / bounds.width * 100,
          top: Math.max(0, Math.min(bounds.height - box.height, start.top + dy - bounds.top)) / bounds.height * 100,
        };
        sticker.classList.add('is-positioned');
        sticker.style.left = `${position.left}%`;
        sticker.style.top = `${position.top}%`;
        sticker.classList.add('is-dragging');
      };
      const finish = (e, cancelled = false) => {
        if (e && e.pointerId !== event.pointerId) return;
        sticker.removeEventListener('pointermove', move);
        sticker.removeEventListener('pointerup', up);
        sticker.removeEventListener('pointercancel', cancel);
        sticker.removeEventListener('lostpointercapture', cancel);
        doc.removeEventListener('keydown', key);
        this._stickerDragCancel = null;
        delete layer.dataset.dragging;
        if (sticker.hasPointerCapture(event.pointerId)) sticker.releasePointerCapture(event.pointerId);
        sticker.classList.remove('is-dragging');
        suppressClick = moved;
        if (cancelled || !position) { restorePosition(); return; }
        layer.dataset.saving = 'true';
        this.updateSticker(filePath, item, {position}, true).catch(err => {
          restorePosition();
          new Notice('贴纸位置保存失败：' + (err.message || err));
        }).finally(() => {
          delete layer.dataset.saving;
          delete layer.dataset.sig;
          if (!this._unloading) this.ensurePermanentMarks();
        });
      };
      const up = e => finish(e);
      const cancel = e => finish(e, true);
      const key = e => { if (e.key === 'Escape') { e.preventDefault(); finish(null, true); } };
      this._stickerDragCancel = () => finish(null, true);
      sticker.addEventListener('pointermove', move);
      sticker.addEventListener('pointerup', up);
      sticker.addEventListener('pointercancel', cancel);
      sticker.addEventListener('lostpointercapture', cancel);
      doc.addEventListener('keydown', key);
    });
  }

  paintStickersForPage(page, filePath, pageNumber) {
    const items = (this.settings.stickers[filePath] || []).filter(h => h.page === pageNumber);
    let layer = page.querySelector(':scope > .pdf-hover-sticker-layer');
    if (layer?.dataset.dragging || layer?.dataset.saving) return;
    if (!items.length) { layer?.remove(); return; }
    const sig = JSON.stringify(items);
    if (layer?.dataset.sig === sig) return;
    if (!layer) {
      layer = page.ownerDocument.createElement('div');
      layer.className = 'pdf-hover-sticker-layer';
      page.appendChild(layer);
    }
    layer.replaceChildren();
    layer.dataset.sig = sig;
    const positions = [];
    for (const item of items) {
      const anchor = item.rects[0];
      if (!anchor) continue;
      let top = Math.max(8, Math.min(94, anchor.top));
      const left = Math.max(0, Math.min(75, anchor.left));
      // Stagger stickers on the same paragraph, keeping each one reachable.
      while (positions.some(p => Math.abs(p.top - top) < 4 && Math.abs(p.left - left) < 24) && top < 94) top += 4;
      positions.push({top, left});
      const sticker = layer.appendChild(page.ownerDocument.createElement('button'));
      sticker.type = 'button';
      sticker.className = 'pdf-hover-sticker';
      sticker.dataset.stickerId = item.id;
      const positioned = Number.isFinite(item.position?.left) && Number.isFinite(item.position?.top);
      sticker.style.left = positioned
        ? `clamp(0px, ${item.position.left}%, calc(100% - clamp(96px, 22%, 180px)))` : `${left}%`;
      sticker.style.top = positioned ? `clamp(0px, ${item.position.top}%, calc(100% - 64px))` : `${Math.min(94, top)}%`;
      sticker.classList.toggle('is-positioned', positioned);
      sticker.style.setProperty('--sticker-color', item.color);
      sticker.title = `${item.zh}${item.note ? '\n笔记：' + item.note : ''}\n拖动可移动，松手自动保存；点击编辑笔记`;
      sticker.setAttribute('aria-label', `译文贴纸：${item.zh.slice(0, 50)}，点击编辑笔记`);
      const label = sticker.appendChild(page.ownerDocument.createElement('span'));
      label.className = 'pdf-hover-sticker-label';
      label.textContent = item.note ? '⠿ 译文 · 有笔记' : '⠿ 译文贴纸';
      label.title = '按住拖动贴纸（Esc 取消）';
      const excerpt = sticker.appendChild(page.ownerDocument.createElement('span'));
      excerpt.className = 'pdf-hover-sticker-excerpt';
      excerpt.textContent = item.zh;
      this.bindStickerDrag(sticker, page, layer, item, filePath);
    }
  }

  renderPalette(container, selected = this.settings.markColor, onSelect) {
    const doc = container.ownerDocument;
    const palette = doc.createElement('div');
    palette.className = 'pdf-hover-palette';
    palette.setAttribute('role', 'group');
    palette.setAttribute('aria-label', '标注颜色预设');
    const colors = normalizePresets(this.settings.colorPresets);
    if (!colors.some(c => c.value === selected)) colors.push({name: '当前颜色', value: selected});
    for (const color of colors) {
      const button = palette.appendChild(doc.createElement('button'));
      button.type = 'button';
      button.className = 'pdf-hover-swatch';
      button.dataset.color = color.value;
      button.style.setProperty('--swatch', color.value);
      button.title = color.name;
      button.setAttribute('aria-label', color.name);
      button.setAttribute('aria-pressed', String(color.value === selected));
      button.classList.toggle('is-active', color.value === selected);
      button.addEventListener('pointerdown', event => event.preventDefault());
      button.onclick = async () => {
        if (onSelect) {
          onSelect(color.value);
          return;
        }
        try { await this.setMarkColor(color.value); }
        catch (err) { new Notice(`标注颜色保存失败：${err.message || err}`); }
      };
    }
    container.appendChild(palette);
  }

  refreshPalettes() {
    const docs = new Set([document, ...(this.docs || []), this.card?.ownerDocument]);
    if (this.markTools && !this.markTools.busy) this.renderMarkTools(this.markTools);
    for (const doc of docs) doc?.querySelectorAll('.pdf-hover-palette').forEach(old => {
      if (old.closest('.pdf-hover-mark-tools')) return;
      const host = doc.createElement('div');
      this.renderPalette(host);
      old.replaceWith(host.firstChild);
    });
    this.syncPdfToolbars();
    this.refreshSelectionTools();
  }

  renderPresetEditor(container) {
    const doc = container.ownerDocument;
    const editor = container.appendChild(doc.createElement('div'));
    editor.className = 'pdf-hover-preset-editor';
    const save = (selectedReplacement) => {
      this.refreshPalettes();
      const saved = selectedReplacement ? this.setMarkColor(selectedReplacement) : this.saveData(this.settings);
      saved.catch(err => new Notice('颜色预设保存失败：' + (err.message || err)));
    };
    const draw = () => {
      this.settings.colorPresets = normalizePresets(this.settings.colorPresets);
      editor.replaceChildren();
      this.settings.colorPresets.forEach((color, index) => {
        const row = editor.appendChild(doc.createElement('div'));
        row.className = 'pdf-hover-preset-row';
        const picker = row.appendChild(doc.createElement('input'));
        picker.type = 'color'; picker.value = color.value;
        picker.className = 'pdf-hover-preset-picker';
        picker.setAttribute('aria-label', `预设 ${index + 1} 取色器`);
        const name = row.appendChild(doc.createElement('input'));
        name.type = 'text'; name.value = color.name; name.maxLength = 24;
        name.setAttribute('aria-label', `预设 ${index + 1} 名称`);
        const hex = row.appendChild(doc.createElement('input'));
        hex.type = 'text'; hex.value = color.value; hex.maxLength = 7; hex.spellcheck = false;
        hex.placeholder = '#7298c4'; hex.setAttribute('aria-label', `预设 ${index + 1} HEX 色值`);
        const error = row.appendChild(doc.createElement('span'));
        error.className = 'pdf-hover-preset-error'; error.setAttribute('aria-live', 'polite');
        name.onchange = () => { color.name = name.value.trim() || `颜色 ${index + 1}`; name.value = color.name; save(); };
        const validate = () => {
          const value = normalizeHex(hex.value);
          hex.setAttribute('aria-invalid', String(!value));
          error.textContent = value ? '' : '请输入 3 或 6 位 HEX 色值';
          return value;
        };
        const changeColor = value => {
          const replaceSelected = color.value === this.settings.markColor && value !== color.value;
          color.value = value;
          hex.value = value;
          picker.value = value;
          validate();
          save(replaceSelected ? value : undefined);
        };
        hex.oninput = validate;
        hex.onchange = () => {
          const value = validate();
          if (value) changeColor(value);
        };
        picker.onchange = () => changeColor(picker.value);
        if (index < QUICK_COLOR_COUNT) {
          const slot = row.appendChild(doc.createElement('span'));
          slot.className = 'pdf-hover-preset-slot';
          slot.textContent = `快捷色 ${index + 1}`;
        } else {
          const move = row.appendChild(doc.createElement('select'));
          move.setAttribute('aria-label', `将 ${color.name} 设为顶部快捷色`);
          move.add(new Option('设为快捷色', '', true, true));
          for (let slot = 0; slot < QUICK_COLOR_COUNT; slot++) {
            move.add(new Option(`替换快捷色 ${slot + 1}`, String(slot)));
          }
          move.onchange = () => {
            if (move.value === '') return;
            const target = Number(move.value);
            const presets = this.settings.colorPresets;
            [presets[target], presets[index]] = [presets[index], presets[target]];
            draw();
            save();
          };
        }
        const remove = row.appendChild(doc.createElement('button'));
        remove.type = 'button'; remove.textContent = '删除';
        remove.setAttribute('aria-label', `删除预设 ${index + 1}`);
        remove.disabled = this.settings.colorPresets.length <= QUICK_COLOR_COUNT;
        remove.onclick = () => { this.settings.colorPresets.splice(index, 1); draw(); save(); };
      });
      const actions = editor.appendChild(doc.createElement('div'));
      actions.className = 'pdf-hover-preset-actions';
      const add = actions.appendChild(doc.createElement('button'));
      add.type = 'button'; add.textContent = '添加颜色'; add.disabled = this.settings.colorPresets.length >= 16;
      add.onclick = () => { this.settings.colorPresets.push({name: '新颜色', value: '#7298c4'}); draw(); save(); };
      const reset = actions.appendChild(doc.createElement('button'));
      reset.type = 'button'; reset.textContent = '恢复默认预设';
      reset.onclick = () => { this.settings.colorPresets = normalizePresets(null); draw(); save(); };
    };
    draw();
  }

  ensureCard(doc) {
    if (this.card?.ownerDocument === doc) {
      const host = this.externalView?.contentEl;
      const parent = host?.ownerDocument === doc ? host : doc.body;
      if (this.card.parentElement !== parent) parent.appendChild(this.card);
      this.applyChrome();
      this.syncPinUi();
      this.syncExternalUi();
      return;
    }
    this.card?.remove();
    const card = doc.createElement('section');
    card.className = 'pdf-hover-card';
    card.hidden = true;
    card.setAttribute('aria-label', 'PDF 段落对照翻译');

    const header = card.appendChild(doc.createElement('header'));
    header.className = 'pdf-hover-header';
    const title = header.appendChild(doc.createElement('span'));
    title.className = 'pdf-hover-title';
    title.textContent = '段落翻译';
    title.title = '按住拖动浮窗';

    const actions = header.appendChild(doc.createElement('div'));
    actions.className = 'pdf-hover-actions';

    const mkBtn = (cls, text, titleText, onClick) => {
      const btn = actions.appendChild(doc.createElement('button'));
      btn.type = 'button';
      btn.className = cls;
      btn.textContent = text;
      btn.title = titleText;
      btn.onclick = e => { e.stopPropagation(); onClick(); };
      return btn;
    };

    mkBtn('pdf-hover-tool', 'A−', '减小字号', () => this.bumpFont(-1));
    mkBtn('pdf-hover-tool', 'A+', '增大字号', () => this.bumpFont(1));
    this.copyBtn = actions.appendChild(doc.createElement('button'));
    this.copyBtn.type = 'button';
    this.copyBtn.className = 'pdf-hover-tool';
    this.copyBtn.textContent = '复制';
    this.copyBtn.title = '复制译文（Shift+点击复制原文+译文）';
    this.copyBtn.onclick = e => {
      e.stopPropagation();
      this.copyTranslation(e.shiftKey);
    };
    this.externalBtn = mkBtn('pdf-hover-external-btn', '独立窗', '在独立窗口显示翻译', () => this.toggleExternalWindow());
    this.dockBtn = mkBtn('pdf-hover-dock-btn', '主窗口', '在 Obsidian 主窗口的分栏中显示翻译页面', () => this.openTranslationPanel(false));
    this.floatBtn = mkBtn('pdf-hover-float-btn', '小浮窗', '恢复 PDF 旁边的小浮窗', () => this.closeExternalWindow());
    this.topBtn = mkBtn('pdf-hover-top-btn', '置顶', '使独立翻译窗口始终显示在其他窗口前面', () => this.toggleAlwaysOnTop());
    this.markBtn = mkBtn('pdf-hover-mark-btn', '标记', '确认当前反选为永久高亮（Alt+H）；在 PDF 选中已标记文字再按 Alt+H 可取消', () => {
      this.handleHighlightHotkey();
    });
    mkBtn('pdf-hover-sticky-btn', '贴译文', '把选中译文或整段译文保存为 PDF 贴纸', () => this.createSticker());
    mkBtn('pdf-hover-note-btn', '笔记', '为当前译文添加笔记', () => this.openNoteEditor());
    this.lockBtn = mkBtn('pdf-hover-lock', '锁定本段', '暂停本视图的悬停切换并保留当前段落', () => this.toggleContentLock());
    this.pinBtn = mkBtn('pdf-hover-pin', '固定', '固定窗口（移开鼠标不关闭）', () => this.togglePin());
    mkBtn('pdf-hover-close', '×', '关闭 (Esc)', () => this.externalLeaf ? this.closeExternalWindow() : this.hide(true));
    this.clearSelectionBtn = mkBtn('pdf-hover-tool', '清除选区', '清除联动选区，恢复保存整段译文', () => {
      this.card.ownerDocument.getSelection()?.removeAllRanges();
      this.clearReversePreview();
      if (this.active) this.markBlock();
    });

    this.source = card.appendChild(doc.createElement('div'));
    this.source.className = 'pdf-hover-source';
    this.result = card.appendChild(doc.createElement('div'));
    this.result.className = 'pdf-hover-result';
    this.result.title = '选中文联动英文，选英文联动中文；按句对照，译文拆句时近似定位';
    this.source.title = this.result.title;
    this.footer = card.appendChild(doc.createElement('div'));
    this.footer.className = 'pdf-hover-foot';

    const handle = card.appendChild(doc.createElement('div'));
    handle.className = 'pdf-hover-resize';
    handle.title = '拖动调整宽度';

    header.addEventListener('pointerdown', e => this.startDrag(e));
    handle.addEventListener('pointerdown', e => this.startResize(e));
    for (const button of card.querySelectorAll('button')) button.addEventListener('pointerdown', e => e.preventDefault());
    card.addEventListener('pointerenter', () => {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    });
    card.addEventListener('pointerleave', () => {
      if (!this.pinned) this.scheduleHide();
    });

    const host = this.externalView?.contentEl;
    (host?.ownerDocument === doc ? host : doc.body).appendChild(card);
    this.card = card;
    this.applyChrome();
    this.syncSourceVisibility();
    this.syncPinUi();
    this.syncExternalUi();
  }

  async toggleExternalWindow() {
    return this.openTranslationPanel(!this.isExternalWindow());
  }

  isExternalWindow() {
    const doc = this.externalView?.containerEl?.ownerDocument;
    return !!this.externalLeaf && !!doc?.defaultView && doc !== document;
  }

  async openTranslationPanel(external) {
    if (this._externalBusy) return;
    this._externalBusy = true;
    const previousLeaf = this.externalLeaf;
    const previousView = this.externalView;
    const previousDoc = this.externalWindowDoc;
    const previousFloating = this.floatingState;
    let leaf;
    try {
      if (previousLeaf && this.isExternalWindow() === external) {
        await this.app.workspace.revealLeaf(previousLeaf);
        return;
      }
      this.cancelHoverCandidate();
      this.unlockContent();
      if (!previousLeaf) this.floatingState = {pinned: this.pinned, userPlaced: this.userPlaced};
      if (external) {
        leaf = this.app.workspace.openPopoutLeaf({
          size: {width: Math.max(440, this.settings.cardWidth + 48), height: 620},
        });
      } else {
        let mainLeaf = this.active?.leaf;
        if (mainLeaf?.containerEl?.ownerDocument !== document || mainLeaf === previousLeaf) mainLeaf = null;
        if (!mainLeaf) this.app.workspace.iterateAllLeaves(candidate => {
          if (!mainLeaf && candidate !== previousLeaf && candidate.getRoot() === this.app.workspace.rootSplit) mainLeaf = candidate;
        });
        if (!mainLeaf) throw new Error('找不到主窗口中的标签页');
        leaf = this.app.workspace.createLeafBySplit(mainLeaf, 'vertical');
      }
      this.externalLeaf = leaf;
      // Popout creation returns before Electron adopts its DOM into the new document.
      const started = Date.now();
      while (external && leaf.containerEl.ownerDocument === document) {
        if (Date.now() - started > 10000 || this._unloading) throw new Error('独立窗口未能完成加载');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      await leaf.setViewState({type: EXTERNAL_VIEW_TYPE, active: true, state: {}});
      await this.app.workspace.revealLeaf(leaf);
      if (previousLeaf && previousLeaf !== leaf) previousLeaf.detach();
      this.syncExternalUi();
    } catch (err) {
      this.releaseAlwaysOnTop();
      this.externalLeaf = previousLeaf;
      this.externalView = previousView;
      this.externalWindowDoc = previousDoc;
      if (!previousLeaf && this.floatingState) {
        this.pinned = this.floatingState.pinned;
        this.userPlaced = this.floatingState.userPlaced;
      }
      this.floatingState = previousFloating;
      if (leaf && leaf !== previousLeaf) leaf.detach();
      this.restoreCardInDocument(previousDoc || this.active?.page?.ownerDocument || document);
      this.applyAlwaysOnTop();
      new Notice('无法切换翻译页面：' + (err.message || err));
    } finally { this._externalBusy = false; }
  }

  mountExternalView(view) {
    if (this._unloading) return;
    const alreadyMounted = this.externalView === view && this.card?.parentElement === view.contentEl;
    this.externalLeaf = view.leaf;
    this.externalView = view;
    this.externalWindowDoc = view.containerEl.ownerDocument;
    this.bindDocument(this.externalWindowDoc);
    if (!alreadyMounted) {
      this.restoreCardInDocument(this.externalWindowDoc);
      this.pinned = true;
      this.syncPinUi();
    }
    this.applyAlwaysOnTop();
    this.syncExternalUi();
  }

  async closeExternalWindow() {
    if (this._externalBusy) return;
    const leaf = this.externalLeaf;
    this.returnToFloatingCard();
    if (leaf) {
      try { leaf.detach(); } catch (err) { console.warn('[pdf-hover-translator] close popout failed', err); }
    }
  }

  returnToFloatingCard() {
    this.cancelHoverCandidate();
    this.unlockContent();
    this.releaseAlwaysOnTop();
    this.externalLeaf = null;
    this.externalView = null;
    this.externalWindowDoc = null;
    this.pinned = this.floatingState?.pinned || false;
    this.userPlaced = this.floatingState?.userPlaced || false;
    this.floatingState = null;
    if (this._unloading) return;
    this.restoreCardInDocument(this.active?.page?.ownerDocument || document);
    if (!this.settings.enabled) this.hide(true);
    this.syncExternalUi();
  }

  restoreCardInDocument(doc) {
    const sourceText = this.active?.block?.text || '';
    const resultText = this.settings.enabled
      ? (this.active && this.result?.textContent) || '在 PDF 中悬停一段文字，译文会显示在这里。'
      : '悬停翻译已关闭，可在 PDF 顶部工具栏开启。';
    this.clearTextHits();
    this.ensureCard(doc);
    this.source.textContent = sourceText;
    this.result.textContent = resultText;
    this.syncSourceVisibility();
    this.card.hidden = false;
    this.applyChrome();
    this.syncPinUi();
    this.position();
    if (this.reversePreview && this.active) {
      this.reversePreview.pageEl = this.resolveActivePage();
      this.paintSourceHit(this.reversePreview.srcStart, this.reversePreview.srcEnd);
      if (this.reversePreview.zhStart != null) this.paintTextHit(this.result, this.reversePreview.zhStart, this.reversePreview.zhEnd, 'pdf-hover-target');
      this.paintReversePreview();
    }
  }

  syncExternalUi() {
    if (!this.externalBtn) return;
    const hosted = !!this.externalLeaf;
    const external = this.isExternalWindow();
    this.externalBtn.textContent = external ? '主窗口' : '独立窗';
    this.externalBtn.title = external ? '将翻译页面放进 Obsidian 主窗口的分栏' : '在 Obsidian 外部的独立窗口显示翻译页面';
    this.externalBtn.setAttribute('aria-pressed', String(external));
    this.externalBtn.classList.toggle('is-active', external);
    if (this.dockBtn) this.dockBtn.hidden = hosted;
    if (this.floatBtn) this.floatBtn.hidden = !hosted;
    if (this.topBtn) {
      const top = external && !!this.settings.alwaysOnTop;
      this.topBtn.hidden = !external;
      this.topBtn.textContent = top ? '已置顶' : '置顶';
      this.topBtn.title = top ? '取消始终置顶' : '始终显示在其他窗口前面';
      this.topBtn.classList.toggle('is-active', top);
      this.topBtn.setAttribute('aria-pressed', String(top));
    }
  }

  releaseAlwaysOnTop() {
    const nativeWindow = this._topWindow;
    this._topWindow = null;
    if (nativeWindow) {
      try { if (!nativeWindow.isDestroyed?.()) nativeWindow.setAlwaysOnTop(false); }
      catch (err) { console.warn('[pdf-hover-translator] release always-on-top failed', err); }
    }
  }

  applyAlwaysOnTop() {
    const nativeWindow = this.isExternalWindow() ? this.externalWindowDoc?.defaultView?.electronWindow : null;
    if (this._topWindow && this._topWindow !== nativeWindow) this.releaseAlwaysOnTop();
    if (!nativeWindow || typeof nativeWindow.setAlwaysOnTop !== 'function') return false;
    try {
      const enabled = !!this.settings.alwaysOnTop;
      if (nativeWindow.isAlwaysOnTop?.() !== enabled) nativeWindow.setAlwaysOnTop(enabled);
      this._topWindow = nativeWindow;
      return true;
    } catch (err) {
      console.warn('[pdf-hover-translator] always-on-top failed', err);
      return false;
    }
  }

  async toggleAlwaysOnTop() {
    if (!this.isExternalWindow()) {
      new Notice('请先切换到独立翻译窗口，再使用置顶');
      return;
    }
    this.settings.alwaysOnTop = !this.settings.alwaysOnTop;
    if (!this.applyAlwaysOnTop()) {
      this.settings.alwaysOnTop = !this.settings.alwaysOnTop;
      new Notice('此窗口暂不支持置顶');
      return;
    }
    this.syncExternalUi();
    await this.saveData(this.settings);
  }

  applyChrome() {
    if (!this.card) return;
    this.card.style.setProperty('--pdf-hover-font-size', `${this.settings.fontSize}px`);
    this.card.classList.toggle('is-external', !!this.externalView);
    this.card.style.width = this.externalView ? '100%' : `${this.settings.cardWidth}px`;
    this.applyHighlightColors();
  }

  async bumpFont(delta) {
    const next = Math.min(24, Math.max(12, this.settings.fontSize + delta));
    if (next === this.settings.fontSize) return;
    this.settings.fontSize = next;
    this.applyChrome();
    await this.saveData(this.settings);
  }

  async copyTranslation(withSource = false) {
    const text = withSource
      ? `${this.source?.textContent || ''}\n\n——\n\n${this.result?.textContent || ''}`
      : (this.result?.textContent || '');
    if (!text.trim() || text.includes('本地模型翻译中')) {
      new Notice('暂无可复制的译文');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      new Notice(withSource ? '已复制原文与译文' : '已复制译文');
    } catch {
      new Notice('复制失败，请手动选择文字');
    }
  }

  togglePin() { if (!this.externalLeaf) this.setPinned(!this.pinned); }

  setPinned(value) {
    if (this.externalLeaf) {
      this.pinned = true;
      clearTimeout(this.leaveTimer);
      this.syncPinUi();
      return;
    }
    this.pinned = !!value;
    if (this.pinned) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
      if (this.settings.savedLeft != null && this.settings.savedTop != null) {
        this.userPlaced = true;
        this.applySavedPosition();
      } else if (this.card && !this.card.hidden) {
        this.userPlaced = true;
        this.rememberPosition();
      }
    } else {
      this.userPlaced = false;
      this.unlockContent();
    }
    this.syncPinUi();
  }

  toggleContentLock() {
    if (this.lockedContext) {
      this.unlockContent();
      return true;
    }
    if (!this.active) return false;
    if (!this.pinned) this.setPinned(true);
    this.cancelHoverCandidate();
    this.lockedContext = this.active;
    this.syncPinUi();
    return true;
  }

  unlockContent() {
    if (!this.lockedContext) return;
    this.lockedContext = null;
    this.syncPinUi();
  }

  syncPinUi() {
    if (!this.card) return;
    this.card.classList.toggle('is-pinned', this.pinned);
    this.card.classList.toggle('is-locked', !!this.lockedContext);
    this.card.classList.toggle('has-reverse', !!this.reversePreview);
    if (this.pinBtn) {
      this.pinBtn.disabled = !!this.externalLeaf;
      this.pinBtn.textContent = this.pinned ? '已固定' : '固定';
      this.pinBtn.title = this.externalLeaf ? '翻译面板保持打开；需要悬浮时点击「小浮窗」' : this.pinned ? '取消固定' : '固定窗口（移开鼠标不关闭）';
      this.pinBtn.setAttribute('aria-pressed', String(this.pinned));
    }
    if (this.lockBtn) {
      this.lockBtn.disabled = !this.active;
      this.lockBtn.textContent = this.lockedContext ? '恢复悬停' : '锁定本段';
      this.lockBtn.title = this.lockedContext ? '恢复随悬停切换译文' : '暂停本视图的悬停切换并保留当前段落';
      this.lockBtn.setAttribute('aria-pressed', String(!!this.lockedContext));
    }
    if (this.markBtn) {
      this.markBtn.classList.toggle('is-active', !!this.reversePreview);
    }
    if (this.clearSelectionBtn) this.clearSelectionBtn.hidden = !this.reversePreview;
    this.updateFooter();
  }

  updateFooter() {
    if (!this.footer) return;
    this.footer.textContent = this.active && this.reversePreview ? 'Alt+H 确认标记' : '';
    this.footer.hidden = !this.footer.textContent;
  }

  startDrag(e) {
    if (this.externalLeaf) return;
    if (e.button !== 0) return;
    if (e.target.closest('button')) return;
    if (!this.card) return;
    e.preventDefault();
    const rect = this.card.getBoundingClientRect();
    this.drag = {
      ox: e.clientX - rect.left,
      oy: e.clientY - rect.top,
      doc: this.card.ownerDocument,
    };
    this.card.classList.add('is-dragging');
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    const doc = this.drag.doc;
    this._dragMove = ev => this.onDragMove(ev);
    this._dragUp = () => this.endDrag();
    doc.addEventListener('pointermove', this._dragMove, true);
    doc.addEventListener('pointerup', this._dragUp, true);
    doc.addEventListener('pointercancel', this._dragUp, true);
    doc.addEventListener('lostpointercapture', this._dragUp, true);
  }

  onDragMove(e) {
    if (!this.drag || !this.card) return;
    const win = this.card.ownerDocument.defaultView;
    const w = this.card.offsetWidth;
    const h = this.card.offsetHeight;
    let x = e.clientX - this.drag.ox;
    let y = e.clientY - this.drag.oy;
    x = Math.max(8, Math.min(x, win.innerWidth - w - 8));
    y = Math.max(8, Math.min(y, win.innerHeight - h - 8));
    Object.assign(this.card.style, {left: `${x}px`, top: `${y}px`});
    this.userPlaced = true;
  }

  endDrag() {
    if (!this.drag) return;
    const doc = this.drag.doc;
    doc.removeEventListener('pointermove', this._dragMove, true);
    doc.removeEventListener('pointerup', this._dragUp, true);
    doc.removeEventListener('pointercancel', this._dragUp, true);
    doc.removeEventListener('lostpointercapture', this._dragUp, true);
    this.drag = null;
    this.card?.classList.remove('is-dragging');
    if (this.userPlaced) {
      if (!this.pinned) this.setPinned(true);
      this.rememberPosition();
    }
  }

  startResize(e) {
    if (this.externalLeaf) return;
    if (e.button !== 0 || !this.card) return;
    e.preventDefault();
    e.stopPropagation();
    this.resize = {
      startX: e.clientX,
      startW: this.card.offsetWidth,
      doc: this.card.ownerDocument,
    };
    this.card.classList.add('is-resizing');
    this._resizeMove = ev => this.onResizeMove(ev);
    this._resizeUp = () => this.endResize();
    this.resize.doc.addEventListener('pointermove', this._resizeMove, true);
    this.resize.doc.addEventListener('pointerup', this._resizeUp, true);
    this.resize.doc.addEventListener('pointercancel', this._resizeUp, true);
  }

  onResizeMove(e) {
    if (!this.resize || !this.card) return;
    const win = this.card.ownerDocument.defaultView;
    const next = Math.min(
      Math.max(280, this.resize.startW + (e.clientX - this.resize.startX)),
      Math.min(720, win.innerWidth - 24),
    );
    this.settings.cardWidth = Math.round(next);
    this.card.style.width = `${this.settings.cardWidth}px`;
    if (this.userPlaced || this.pinned) this.clampCard();
    else this.position();
  }

  endResize() {
    if (!this.resize) return;
    const doc = this.resize.doc;
    doc.removeEventListener('pointermove', this._resizeMove, true);
    doc.removeEventListener('pointerup', this._resizeUp, true);
    doc.removeEventListener('pointercancel', this._resizeUp, true);
    this.resize = null;
    this.card?.classList.remove('is-resizing');
    this.saveData(this.settings);
  }

  rememberPosition() {
    if (this.externalLeaf) return;
    if (!this.card) return;
    const left = parseFloat(this.card.style.left);
    const top = parseFloat(this.card.style.top);
    if (Number.isFinite(left) && Number.isFinite(top)) {
      this.settings.savedLeft = left;
      this.settings.savedTop = top;
      this.saveData(this.settings);
    }
  }

  applySavedPosition() {
    if (!this.card || this.settings.savedLeft == null || this.settings.savedTop == null) return;
    Object.assign(this.card.style, {
      left: `${this.settings.savedLeft}px`,
      top: `${this.settings.savedTop}px`,
    });
    this.clampCard();
  }

  clampCard() {
    if (this.externalLeaf) return;
    if (!this.card) return;
    const win = this.card.ownerDocument.defaultView;
    const w = this.card.offsetWidth;
    const h = this.card.offsetHeight;
    let x = parseFloat(this.card.style.left) || 12;
    let y = parseFloat(this.card.style.top) || 12;
    x = Math.max(8, Math.min(x, win.innerWidth - w - 8));
    y = Math.max(8, Math.min(y, win.innerHeight - h - 8));
    Object.assign(this.card.style, {left: `${x}px`, top: `${y}px`});
  }

  markBlock() {
    this.mark?.remove();
    const {page, block, size} = this.active;
    const layer = page.ownerDocument.createElement('div');
    layer.className = 'pdf-hover-mark-layer';
    for (const l of block.lines) {
      const mark = layer.appendChild(page.ownerDocument.createElement('div'));
      mark.className = 'pdf-hover-mark';
      Object.assign(mark.style, colorStyle(this.settings.markColor, this.currentMarkStyle(), 0.10), {
        left: `${l.x / size.width * 100}%`,
        top: `${l.y / size.height * 100}%`,
        width: `${l.w / size.width * 100}%`,
        height: `${l.h / size.height * 100}%`,
      });
    }
    page.appendChild(layer);
    this.mark = layer;
  }

  position() {
    if (this.externalLeaf) return;
    if (!this.card || this.card.hidden) return;
    if (this.userPlaced || (this.pinned && this.settings.savedLeft != null && this.settings.savedTop != null)) {
      if (!this.card.style.left) this.applySavedPosition();
      else this.clampCard();
      return;
    }
    if (!this.active) return;
    const {page, block: b, size: s, hoverX} = this.active;
    const r = pdfPageContentRect(page);
    const win = page.ownerDocument.defaultView;
    const left = r.left + b.x / s.width * r.width;
    const right = left + b.w / s.width * r.width;
    const top = r.top + b.y / s.height * r.height;
    const w = this.card.offsetWidth;
    const h = this.card.offsetHeight;
    let x = right + 14;
    if (x + w > win.innerWidth - 12) {
      if (left - w - 14 >= 12 || r.left + hoverX * r.width > win.innerWidth / 2) x = left - w - 14;
    }
    x = Math.max(12, Math.min(x, win.innerWidth - w - 12));
    Object.assign(this.card.style, {
      left: `${x}px`,
      top: `${Math.max(12, Math.min(top, win.innerHeight - h - 16))}px`,
    });
  }

  showError(message) {
    if (this.card && !this.card.hidden) this.result.textContent = '翻译失败：' + message;
  }

  hide(force = false, keepPanel = false) {
    this.cancelHoverCandidate();
    if (this.externalLeaf && !force) return;
    if (this.externalLeaf && force && !keepPanel && !this._unloading) {
      this.closeExternalWindow();
      return;
    }
    if (this.pinned && !force) return;
    clearTimeout(this.leaveTimer);
    this.leaveTimer = null;
    ++this.sequence;
    this.controller?.abort();
    this.controller = null;
    this.endDrag();
    this.endResize();
    this.pinned = false;
    this.userPlaced = false;
    this.active = null;
    this.unlockContent();
    this.clearReversePreview();
    this.syncPinUi();
    if (keepPanel && this.externalLeaf && this.card) {
      this.source.textContent = '';
      this.result.textContent = '悬停翻译已关闭，可在 PDF 顶部工具栏开启。';
      this.syncSourceVisibility();
    } else {
      this.card?.setAttribute('hidden', '');
    }
    this.mark?.remove();
    this.mark = null;
  }

  onunload() {
    this._unloading = true;
    this.closeMarkTools();
    this.closeSelectionTools();
    for (const view of this.pdfRefreshes.keys()) this.finishPdfRefresh(view);
    for (const [view, state] of this.liveMarkupViews) {
      this.clearLiveMarkup(view);
      if (view.file && view.viewer?.child?.pdfViewer?.pdfDocument === state.pdf) {
        view.onLoadFile(view.file).catch(console.warn);
      }
    }
    this._stickerDragCancel?.();
    this.releaseAlwaysOnTop();
    clearTimeout(this.timer);
    clearTimeout(this._revTimer);
    clearTimeout(this._ensureMarksTimer);
    this.colorModal?.close();
    this.noteModal?.close();
    this.endDrag();
    this.endResize();
    this.hide(true);
    try { this.externalLeaf?.detach(); } catch (err) { console.warn('[pdf-hover-translator] unload popout failed', err); }
    this.externalLeaf = null;
    this.externalView = null;
    this.externalWindowDoc = null;
    this.card?.remove();
    for (const doc of this.docs) {
      doc.querySelectorAll('.pdf-hover-toolbar, .pdf-hover-perm-layer, .pdf-hover-reverse-layer, .pdf-hover-mark-layer, .pdf-hover-sticker-layer')
        .forEach(el => el.remove());
      doc.querySelectorAll('.pdf-hover-relative-page').forEach(el => el.classList.remove('pdf-hover-relative-page'));
    }
    this.docs.clear();
    this.cache.clear();
  }
};

class HoverSettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const el = this.containerEl;
    el.empty();
    const p = this.plugin;

    new Setting(el)
      .setName('鼠标悬停翻译')
      .setDesc('开启后，鼠标停留的段落会交给 LLM Translator，并由它发送到你选择的翻译服务。也可在 PDF 工具栏关闭。')
      .addToggle(t => t.setValue(p.settings.enabled).onChange(v => p.setTranslationEnabled(v)));

    new Setting(el)
      .setName('LLM Translator')
      .setDesc('悬停翻译需要安装并启用 LLM Translator。')
      .controlEl.createEl('a', {
        text: '打开社区插件页面',
        attr: {href: 'obsidian://show-plugin?id=llm-translator'},
      });

    new Setting(el)
      .setName('显示原文')
      .setDesc('控制翻译卡中是否显示译文对应的 PDF 原文。')
      .addToggle(t => t.setValue(p.settings.showSource).onChange(v => p.setSourceVisible(v)));

    new Setting(el)
      .setName('停留时间（毫秒）')
      .addSlider(s => s.setLimits(300, 1500, 100).setValue(p.settings.delay).setDynamicTooltip()
        .onChange(async v => {
          p.settings.delay = v;
          await p.saveData(p.settings);
        }));

    new Setting(el)
      .setName('字体大小')
      .setDesc('也可在浮窗标题栏用 A− / A+ 即时调节。')
      .addSlider(s => s.setLimits(12, 24, 1).setValue(p.settings.fontSize).setDynamicTooltip()
        .onChange(async v => {
          p.settings.fontSize = v;
          p.applyChrome();
          await p.saveData(p.settings);
        }));

    new Setting(el)
      .setName('浮窗宽度')
      .setDesc('也可拖动浮窗右边的把手调整。')
      .addSlider(s => s.setLimits(280, 720, 10).setValue(p.settings.cardWidth).setDynamicTooltip()
        .onChange(async v => {
          p.settings.cardWidth = v;
          p.applyChrome();
          p.position();
          await p.saveData(p.settings);
        }));

    new Setting(el)
      .setName('打开时自动固定')
      .setDesc('浮窗出现后自动固定位置；仍会随悬停切换段落（除非开启下方「锁定内容」）。')
      .addToggle(t => t.setValue(p.settings.autoPin).onChange(async v => {
        p.settings.autoPin = v;
        await p.saveData(p.settings);
      }));

    const paletteSetting = new Setting(el)
      .setName('标记颜色预设')
      .setDesc('选择柔和的固定色块；预览与新标注使用同一种颜色。已有标注保留原色。');
    p.renderPalette(paletteSetting.controlEl);
    new Setting(el)
      .setName('自定义预设颜色')
      .setDesc('前 3 个预设显示在 PDF 顶部。可通过取色器或 HEX 色值编辑，最多保存 16 个颜色。');
    p.renderPresetEditor(el);

    new Setting(el)
      .setName('下一次标记样式')
      .setDesc('选择新标记默认使用的样式。')
      .addDropdown(d => {
        for (const [mode, label] of Object.entries(MARK_STYLES)) d.addOption(mode, label);
        d.setValue(p.currentMarkStyle()).onChange(v => p.setMarkStyle(v));
      });

    new Setting(el)
      .setName('添加与编辑标记')
      .setDesc('在 PDF 中划选文字可标记、写笔记或删除重叠标记。悬停已有标记可更改样式及笔记。');

    new Setting(el)
      .setName('翻译模型')
      .setDesc('沿用 LLM Translator 中的模型、语言和提示词。标记、译文贴纸及其笔记会写入 PDF。');
  }
}

class PdfColorModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen() {
    this.setTitle('标注颜色');
    this.modalEl.classList.add('pdf-hover-color-modal');
    this.plugin.renderPalette(this.contentEl);
    const hint = this.contentEl.appendChild(this.contentEl.ownerDocument.createElement('p'));
    hint.textContent = '前三个颜色固定显示在 PDF 顶部。点击色块取色，也可以输入 HEX 色值。';
    this.plugin.renderPresetEditor(this.contentEl);
  }

  onClose() {
    if (this.plugin.colorModal === this) this.plugin.colorModal = null;
    this.contentEl.replaceChildren();
  }
}

class PdfNoteModal extends Modal {
  constructor(plugin, filePath, mark, kind, selectionMarks) {
    super(plugin.app);
    this.plugin = plugin;
    this.filePath = filePath;
    this.mark = mark;
    this.kind = kind;
    this.selectionMarks = selectionMarks;
  }

  onOpen() {
    const el = this.contentEl;
    el.classList.add('pdf-hover-note-editor');
    this.titleEl.textContent = `${this.kind === 'mark' ? '标记笔记' : '译文贴纸'} · 第 ${this.mark.page} 页`;
    const doc = el.ownerDocument;
    const annotationText = this.mark.zh || this.mark.contents;
    if (annotationText) {
      const translation = el.appendChild(doc.createElement('blockquote'));
      translation.className = 'pdf-hover-note-translation';
      translation.style.setProperty('--sticker-color', this.mark.color || DEFAULT_SETTINGS.markColor);
      translation.textContent = annotationText;
    }
    if (this.mark.text) {
      const details = el.appendChild(doc.createElement('details'));
      details.appendChild(doc.createElement('summary')).textContent = '查看原文';
      details.appendChild(doc.createElement('p')).textContent = this.mark.text;
    }
    const label = el.appendChild(doc.createElement('label'));
    label.textContent = '我的笔记';
    this.input = label.appendChild(doc.createElement('textarea'));
    this.input.placeholder = '记录理解、问题或灵感…';
    this.input.value = this.mark.note || '';
    this.draftKey = this.selectionMarks
      ? JSON.stringify([this.filePath, this.mark.page, this.mark.text, this.mark.rects[0]])
      : this.kind === 'mark'
      ? JSON.stringify([this.filePath, this.mark.id])
      : JSON.stringify([this.filePath, this.mark.page, this.mark.text, this.mark.zh]);
    if (this.plugin.noteDrafts?.has(this.draftKey)) this.input.value = this.plugin.noteDrafts.get(this.draftKey);
    this.input.rows = 6;
    const actions = el.appendChild(doc.createElement('div'));
    actions.className = 'pdf-hover-note-actions';
    const saved = this.kind === 'sticker' && (this.plugin.settings.stickers[this.filePath] || []).some(h => h.id === this.mark.id);
    const button = (text, handler, cls) => {
      const btn = actions.appendChild(doc.createElement('button'));
      btn.type = 'button'; btn.textContent = text;
      if (cls) btn.className = cls;
      btn.onclick = async () => {
        if (this.busy) return;
        this.busy = true;
        const buttons = [...actions.querySelectorAll('button')];
        buttons.forEach(b => b.disabled = true);
        try { await handler(); }
        catch (err) { new Notice('保存失败：' + (err.message || err)); }
        finally { this.busy = false; buttons.forEach(b => b.disabled = false); }
      };
      return btn;
    };
    if (saved) button('删除贴纸', async () => {
      await this.plugin.deleteSticker(this.filePath, this.mark);
      this.close();
      new Notice('译文贴纸已删除');
    }, 'mod-warning');
    button('取消', () => this.close());
    button('保存笔记', async () => {
      if (this.selectionMarks) {
        if (!this.input.value.trim()) {
          new Notice('请输入笔记内容');
          this.input.focus();
          return;
        }
        await this.plugin.saveSelectionMarks(this.filePath, this.selectionMarks, this.input.value);
      } else if (this.kind === 'mark') await this.plugin.updateHighlight(this.filePath, this.mark, {note: this.input.value});
      else await this.plugin.saveStickerNote(this.filePath, this.mark, this.input.value);
      this.saved = true;
      this.close();
      new Notice(this.kind === 'mark' ? '标记笔记已保存到 PDF' : '笔记已随译文贴纸保存到 PDF');
    }, 'mod-cta');
    this.input.focus();
  }

  onClose() {
    // Keep an unsaved draft for this session when Escape/outside-click closes the modal.
    if (!this.saved && this.input && this.input.value !== (this.mark.note || '')) {
      this.plugin.noteDrafts ||= new Map();
      this.plugin.noteDrafts.set(this.draftKey, this.input.value);
    } else this.plugin.noteDrafts?.delete(this.draftKey);
    this.contentEl.replaceChildren();
  }
}
