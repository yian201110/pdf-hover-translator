'use strict';

const assert = require('node:assert/strict');
const {readFileSync, readdirSync} = require('node:fs');
const {join, resolve} = require('node:path');
const test = require('node:test');
const {compileFunction} = require('node:vm');

const root = resolve(__dirname, '..');
const dist = join(root, 'dist');

function loadPlugin() {
  const entry = join(dist, 'main.js');
  const source = readFileSync(entry, 'utf8');
  const evaluate = compileFunction(`${source}\nreturn {Plugin: module.exports, readTextMarkup};`,
    ['require', 'module'], {filename: entry});
  const obsidian = {
    Plugin: class {},
    PluginSettingTab: class {},
    Modal: class {},
    ItemView: class {},
  };
  return evaluate(id => {
    assert.equal(id, 'obsidian', 'the bundle should only require the Obsidian API');
    return obsidian;
  }, {exports: {}});
}

test('release has three Obsidian assets and includes third-party notices', () => {
  assert.deepEqual(readdirSync(dist).sort(), ['main.js', 'manifest.json', 'styles.css']);
  const manifest = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8'));
  assert.equal(manifest.id, 'pdf-hover-translator');
  assert.match(manifest.name, /^[ -~]+$/);
  assert.match(manifest.description, /\.$/);
  assert.equal(manifest.isDesktopOnly, true);
  const bundle = readFileSync(join(dist, 'main.js'), 'utf8');
  assert.equal(bundle, readFileSync(join(root, 'main.js'), 'utf8'));
  assert.ok(bundle.includes(readFileSync(join(root, 'LICENSE'), 'utf8').trimEnd()));
  assert.match(bundle, /Copyright \(c\) 2019 Andrew Dillon/);
  assert.doesNotMatch(bundle, /\bnew\s+Function\s*\(|\beval\s*\(/);
});

test('the bundled plugin edits, creates and removes real PDF annotations', async () => {
  const {Plugin, readTextMarkup} = loadPlugin();
  const plugin = new Plugin();
  const file = {path: 'annotations.pdf'};
  let bytes = readFileSync(join(__dirname, 'fixtures', file.path));
  plugin.pdfWrites = new Map();
  plugin.settings = {markColor: '#ffee33'};
  plugin.getVaultPdfFile = path => path === file.path ? file : null;
  plugin.readPdfBytes = async () => bytes;
  plugin.writePdfBytes = async (_file, updated) => { bytes = updated; };
  plugin.updateEmbeddedMarkIndex = () => {};

  const [legacyMark] = await readTextMarkup(bytes);
  assert.equal(legacyMark.foreign, true);
  assert.equal(legacyMark.note, '旧批注');

  await plugin.updateHighlight(file.path, legacyMark, {note: '更新已有批注'});
  assert.equal((await readTextMarkup(bytes))[0].note, '更新已有批注');

  const mark = {
    id: 'pdf-hover-release-smoke', page: 2, style: 'underline', color: '#a33577',
    rects: [{left: 10, top: 20, width: 35, height: 3, underline: 0.8}],
    note: '新的批注', text: 'A release test', smoothLines: true,
  };
  await plugin.persistMarkToPdf(file.path, mark);
  const stored = (await readTextMarkup(bytes)).find(annotation => annotation.id === mark.id);
  assert.equal(mark.embedded, true);
  assert.equal(stored.page, 2);
  assert.equal(stored.style, 'underline');
  assert.equal(stored.color, mark.color);
  assert.equal(stored.note, mark.note);
  assert.equal(stored.smoothLines, true);

  assert.equal(await plugin._eraseMarksFromPdf(file.path, [legacyMark.id, mark.id]), 2);
  assert.deepEqual(await readTextMarkup(bytes), []);
});

async function hoverWith(llm) {
  const {Plugin} = loadPlugin();
  const plugin = new Plugin();
  const page = {isConnected: true, dataset: {pageNumber: '1'}};
  const leaf = {view: {file: {path: 'annotations.pdf'}}};
  plugin.app = {plugins: {plugins: {'llm-translator': llm}}};
  plugin.settings = {enabled: true, maxChars: 100};
  plugin.hoverCandidate = {seq: 1, point: {x: 10, y: 10}};
  plugin.pdfRefreshes = new Map();
  plugin.cache = new Map();
  plugin.getPageData = async () => ({blocks: [{text: 'The selected paragraph.'}], size: {width: 90, height: 90}});
  plugin.hit = () => true;
  plugin.markBlock = plugin.ensureCard = plugin.clearTextHits = plugin.syncSourceVisibility =
    plugin.applyChrome = plugin.position = plugin.paintPermanentForPage = () => {};
  plugin.source = {};
  plugin.result = {};
  plugin.card = {};
  plugin.showError = message => { plugin.result.textContent = message; };
  await plugin.activate({page, leaf, seq: 1});
  return plugin.result.textContent;
}

test('hover explains that a missing or incompatible translator must be enabled', async () => {
  const hint = '请先开启 LLM Translator 插件。';
  assert.equal(await hoverWith(undefined), hint);
  assert.equal(await hoverWith({settings: {}, translator: {translate: true}}), hint);
});

test('hover sends the PDF paragraph through the configured translator', async () => {
  const translator = {async translate(request) {
    assert.equal(this, translator);
    assert.equal(request.text, 'The selected paragraph.');
    assert.equal(request.sourceLanguage, 'en');
    assert.equal(request.targetLanguage, 'zh');
    assert.equal(request.signal.aborted, false);
    return {translatedText: '段落译文测试'};
  }};
  assert.equal(await hoverWith({settings: {sourceLanguage: 'en', targetLanguage: 'zh'}, translator}), '段落译文测试');
});
