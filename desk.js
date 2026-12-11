
import { formats, paperThemes, views } from './gallery/catalog.js';
import { GalleryState, contextFromGallery, routeLabel } from './gallery/state.js';
import { GalleryRenderer } from './gallery/renderer.js';
import { getRecipe, recipes, transitionSupport } from './transition/recipes.js';
import { TransitionDirector } from './transition/native.js';
import { Recorder } from './capture/recorder.js';
import { ReviewLibrary } from './review/library.js';
import { MotionGraph } from './review/graph.js';
import {
  node, renderHistory, renderSummary, renderShots, renderComparison,
  renderFrameSelection, renderFrameFact, renderCopyGate
} from './review/panels.js';
import { summarizeTake, assessPublication } from './publish/gate.js';
import { makeSheetImages } from './publish/contact-sheet.js';
import { downloadText, formatPublication } from './publish/folio.js';
import { encodeReceipt } from './publish/receipt.js';
import {
  endpointKeys, maxCopyBytes, openCopy, encodeCopy, base64ToBytes,
  resolveShotSource, proofAllowed
} from './publish/copy.js';
import { collectHeadTailPanels, embedPanelOriginals, formatHeadTailProof } from './publish/proof.js';

const byId = id => document.getElementById(id);
const viewport = byId('proof-viewport');
const library = new ReviewLibrary(localStorage);
const preferences = library.preferences;
const state = new GalleryState(preferences.gallery);
const director = new TransitionDirector();
const gallery = new GalleryRenderer({
  viewport,
  content: byId('plate-grid'),
  format: byId('proof-format'),
  summary: byId('proof-title'),
  onSelection: id => state.select(id)
});
const recipeSelect = byId('recipe');
const paperSelect = byId('paper');
const formatSelect = byId('format');
const referenceButton = byId('pin-reference');
const replayButton = byId('replay');
const printButton = byId('print-sheet');
const headTailButton = byId('head-tail-proof');
const saveButton = byId('save-receipt');
const importInput = byId('open-receipt');
const frameSelect = byId('frame-select');
const dismissButton = byId('skip-motion');
const status = byId('run-message');
const history = byId('run-history');
const reviewContent = byId('review-content');
const copyGate = byId('copy-gate');

let frameSelection = null;
let currentReviewId = null;
let switching = false;
let printing = false;
let proofing = false;

// 本次页面会话中打开过的外来副本：takeId -> 副本文档（含内嵌端点图片）。
const copySections = new Map();
// 已写入本机内容寻址媒体库的图片摘要，命中后直接走 /media 标准地址。
const readyMedia = new Set();

function attestationFor(take) {
  return take ? library.copyAttestation(take.id) : null;
}

function takeExportAllowed(take) {
  return proofAllowed(attestationFor(take));
}

function sourceFor(take, shot) {
  return resolveShotSource(shot, copySections.get(take.id) ?? null, readyMedia);
}

function fillOptions(select, values, preferred) {
  for (const [id, { label }] of Object.entries(values)) {
    const option = node('option', label);
    option.value = id;
    select.append(option);
  }
  if (Object.hasOwn(values, preferred)) {
    select.value = preferred;
  }
}

function announce(words, state = 'quiet') {
  status.textContent = words;
  status.dataset.status = state;
}

function rememberSettings() {
  library.remember({ gallery: state.current, recipe: recipeSelect.value });
}

function refreshControls() {
  for (const button of document.querySelectorAll('button[data-view-target]')) {
    button.setAttribute('aria-pressed', String(state.current.view === button.dataset.viewTarget));
  }
  byId('recipe-note').textContent = getRecipe(recipeSelect.value).caption;
  dismissButton.disabled = !switching;
  const active = library.active;
  const exportAllowed = takeExportAllowed(active);
  printButton.disabled = printing || !active || !exportAllowed;
  headTailButton.disabled = proofing || !active || !exportAllowed;
  saveButton.disabled = !active;
  replayButton.disabled = !active;
  referenceButton.disabled = !active;
  const blockedTitle = '这份副本的首尾原图未通过核验，只供核查；已有排练可照常打开。';
  printButton.title = exportAllowed ? '' : blockedTitle;
  headTailButton.title = exportAllowed ? '' : blockedTitle;
  referenceButton.setAttribute('aria-pressed', String(Boolean(library.active && library.reference?.id === library.active.id)));
  referenceButton.textContent = referenceButton.getAttribute('aria-pressed') === 'true' ? '取消参考' : '设为参考';
}

function changeFrame(index) {
  const take = library.active;
  if (take) {
    frameSelection = index;
    paintReview(take);
  }
}

const graph = new MotionGraph(byId('timeline-graph'), changeFrame);

function paintReview(take) {
  const rows = renderFrameSelection(frameSelect, take, frameSelection);
  const selected = rows.find(row => row.index === Number(frameSelect.value));
  graph.setRows(rows, selected?.index);
  renderFrameFact(byId('frame-fact'), selected);
  renderShots(byId('exposures'), take, frameSelection, (owner, shot) => sourceFor(owner, shot));
}

function redrawLibrary() {
  const take = library.active;
  renderHistory(history, library);
  reviewContent.hidden = !take;
  refreshControls();
  if (!take) {
    currentReviewId = null;
    renderCopyGate(copyGate, null, null);
    return;
  }
  if (take.id !== currentReviewId) {
    currentReviewId = take.id;
    frameSelection = null;
  }
  const summary = summarizeTake(take);
  byId('review-title').textContent = routeLabel(take.direction);
  renderSummary(byId('review-summary'), take, summary, assessPublication(take, summary));
  renderCopyGate(copyGate, take, attestationFor(take));
  paintReview(take);
  renderComparison(byId('reference-comparison'), take, library.reference);
}

async function switchView(target) {
  if (!Object.hasOwn(views, target)) {
    return;
  }
  if (switching) {
    announce('正在记录换场，稍后再切换。', 'pending');
    return;
  }
  const before = state.current;
  if (before.view === target) {
    return;
  }
  switching = true;
  const id = crypto.randomUUID();
  const direction = { from: before.view, to: target };
  const recipe = getRecipe(recipeSelect.value);
  const context = contextFromGallery(state, recipe, viewport);
  const created = Date.now();
  const recorder = new Recorder(viewport, id);
  announce('录制中 · ' + routeLabel(direction), 'pending');
  refreshControls();
  try {
    recorder.start();
    await gallery.visibleImages();
    const result = await director.run({
      direction, recipe, recorder,
      async update() {
        state.setView(target, 'transition');
        await gallery.visibleImages();
      }
    });
    const recorded = recorder.stop();
    library.add({ ...recorded, created, direction, context, result });
    let message = result.ended === 'finished' ? '换场完成 · ' + routeLabel(direction) : '换场中断，已保留本次记录。';
    if (!library.lastSave) {
      message += ' 浏览器空间不足，报单仍可下载。';
    }
    announce(message, result.ended === 'finished' ? 'done' : 'error');
  } catch (error) {
    recorder.stop();
    announce('无法保存排练 · ' + error.message, 'error');
  } finally {
    switching = false;
    refreshControls();
  }
}

function replayCurrent() {
  if (library.active) {
    switchView(state.current.view === 'wall' ? 'index' : 'wall');
  }
}

async function downloadPublication() {
  const take = library.active;
  if (!take || printing) {
    return;
  }
  if (!takeExportAllowed(take)) {
    announce('该副本首尾核验未通过，只供核查，不能下载样张。', 'error');
    return;
  }
  printing = true;
  refreshControls();
  try {
    const summary = summarizeTake(take);
    const verdict = assessPublication(take, summary);
    const ref = library.reference?.id === take.id ? null : library.reference;
    const images = await makeSheetImages(take, ref, (owner, shot) => sourceFor(owner, shot));
    const html = formatPublication(take, summary, verdict, images);
    downloadText(html, '换场样张-' + take.id.slice(0, 8) + '.html', 'text/html;charset=utf-8');
    announce(images.some(panel => !panel.image) ? '已下载样张，部分原图当前不可用。' : '已下载换场样张。', 'done');
  } catch (error) {
    announce('无法生成样张 · ' + error.message, 'error');
  } finally {
    printing = false;
    refreshControls();
  }
}

async function downloadHeadTailProof() {
  const take = library.active;
  if (!take || proofing) {
    return;
  }
  if (!takeExportAllowed(take)) {
    announce('该副本首尾缺图或图片不属于本次排练，只供核查，不能出首尾校样。', 'error');
    return;
  }
  proofing = true;
  refreshControls();
  try {
    const summary = summarizeTake(take);
    const verdict = assessPublication(take, summary);
    const panels = await collectHeadTailPanels(take, (owner, shot) => sourceFor(owner, shot));
    const withOriginals = await embedPanelOriginals(panels);
    const html = formatHeadTailProof({
      take,
      verdict,
      panels: withOriginals,
      attestation: attestationFor(take)
    });
    downloadText(html, '首尾校样-' + take.id.slice(0, 8) + '.html', 'text/html;charset=utf-8');
    const unavailable = withOriginals.filter(panel => !panel.dataUrl);
    if (unavailable.length) {
      announce('首尾校样已生成，但 ' + unavailable.map(panel => panel.zh).join('、') + ' 原图当前不可打开。', 'error');
    } else {
      announce('已下载一张首尾校样：开场、收场两张实拍原图，均标明时点。', 'done');
    }
  } catch (error) {
    announce('无法生成首尾校样 · ' + error.message, 'error');
  } finally {
    proofing = false;
    refreshControls();
  }
}

fillOptions(recipeSelect, recipes, preferences.recipe);
fillOptions(paperSelect, paperThemes, state.current.paper);
fillOptions(formatSelect, formats, state.current.format);
byId('enable-shared').checked = state.current.shared;
byId('engine-label').textContent = transitionSupport() ? 'Chromium 原生 View Transition' : '静态换图 · 浏览器无换场能力';
gallery.initial(state.current);

state.addEventListener('change', event => {
  gallery.update(event.detail);
  refreshControls();
  rememberSettings();
});

for (const button of document.querySelectorAll('button[data-view-target]')) {
  button.addEventListener('click', () => switchView(button.dataset.viewTarget));
}
recipeSelect.addEventListener('change', () => {
  refreshControls();
  rememberSettings();
});
paperSelect.addEventListener('change', () => state.setPaper(paperSelect.value));
formatSelect.addEventListener('change', () => state.setFormat(formatSelect.value));
byId('enable-shared').addEventListener('change', event => state.setShared(event.target.checked));
dismissButton.addEventListener('click', () => {
  if (director.skip()) {
    announce('结束动画，等待抵达截图。', 'pending');
  }
});
library.addEventListener('change', event => {
  if (event.detail !== 'preferences') {
    redrawLibrary();
  }
});
history.addEventListener('click', event => {
  const take = event.target.closest('[data-take]');
  if (take) {
    library.select(take.dataset.take);
  }
});
frameSelect.addEventListener('change', () => changeFrame(Number(frameSelect.value)));
referenceButton.addEventListener('click', () => library.toggleReference());
replayButton.addEventListener('click', replayCurrent);
printButton.addEventListener('click', downloadPublication);
headTailButton.addEventListener('click', downloadHeadTailProof);
saveButton.addEventListener('click', async () => {
  const take = library.active;
  if (!take) {
    return;
  }
  saveButton.disabled = true;
  try {
    const section = copySections.get(take.id);
    const payloads = {};
    if (section?.endpoints) {
      // 重新导出本机刚打开的外来副本：沿用文件中携带的原始字节。
      for (const key of endpointKeys) {
        const asset = section.endpoints[key];
        if (asset?.data) {
          payloads[key] = base64ToBytes(asset.data);
        }
      }
    } else {
      // 本机排练：从工作台内容寻址媒体库读取开场、收场两张实拍原图。
      for (const key of endpointKeys) {
        const shot = take.images[key];
        if (!shot?.media) {
          continue;
        }
        const response = await fetch(shot.media.url);
        if (response.ok) {
          payloads[key] = new Uint8Array(await response.arrayBuffer());
        }
      }
    }
    if (endpointKeys.every(key => payloads[key])) {
      const json = await encodeCopy(take, payloads);
      downloadText(json, '排练-' + take.id.slice(0, 8) + '.json', 'application/json');
      announce('已下载排练副本：含开场、收场两张实拍原图，分别标明时点，可交给离线编辑或空白工作台打开。', 'done');
    } else {
      // 取不到端点字节时退回纯索引报单：身份与送刊判断仍可核对，但图片需在原工作台取回。
      downloadText(encodeReceipt(take), '排练-' + take.id.slice(0, 8) + '.json', 'application/json');
      announce('已下载排练报单，但本机缺少首尾原图字节，文件仅含图片索引。', 'error');
    }
  } catch (error) {
    announce('下载排练报单失败 · ' + error.message, 'error');
  } finally {
    refreshControls();
  }
});

async function ingestCopyEndpoint(key, asset) {
  try {
    const response = await fetch('/api/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ledger-Capture': 'workbench' },
      body: JSON.stringify({ endpoints: { [key]: { digest: asset.digest, data: asset.data } } })
    });
    if (!response.ok) {
      return null;
    }
    const saved = await response.json();
    const entry = saved.endpoints?.[key];
    if (entry?.digest) {
      readyMedia.add(entry.digest);
    }
    return entry ?? null;
  } catch {
    // 没有本机导入接口（例如静态托管）时，界面改用副本内嵌 data URL 打开原图。
    return null;
  }
}

importInput.addEventListener('change', async () => {
  const file = importInput.files[0];
  if (!file) {
    return;
  }
  try {
    if (file.size > maxCopyBytes) {
      throw new Error('排练副本超过 32 MB。');
    }
    const opened = await openCopy(await file.text());
    copySections.set(opened.take.id, opened.copy);
    // 先把通过摘要校验的端点原图写入本工作台媒体库，再把排练加入索引，
    // 避免审核区在图片落盘前发起 /media 请求而闪现“无法打开”。
    if (opened.copy?.endpoints) {
      await Promise.all(endpointKeys.map(key => {
        const asset = opened.copy.endpoints[key];
        return asset?.data ? ingestCopyEndpoint(key, asset) : Promise.resolve(null);
      }));
    }
    library.add(opened.take, opened.attestation);
    if (opened.attestation.mode === 'verified') {
      announce('已打开核验通过的排练副本 · ' + routeLabel(opened.take.direction) +
        ' · 开场、收场两张原图齐全且确属本次排练，可继续审片并出首尾校样。', 'done');
    } else {
      announce('副本排练身份可核对，但首尾缺图或混入其他轮次图片；这份副本只供核查，已有排练可照常打开。', 'error');
    }
  } catch (error) {
    announce('打开排练报单失败 · ' + error.message, 'error');
  } finally {
    importInput.value = '';
  }
});
byId('clear-library').addEventListener('click', () => {
  if (library.takes.length && confirm('清空此浏览器里的排练索引？已下载的文件不会移除。')) {
    library.clear();
    announce('已清空排练索引。');
  }
});

redrawLibrary();
