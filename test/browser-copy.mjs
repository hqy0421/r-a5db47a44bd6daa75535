
// 端到端情景回归（需要本机 Chromium）：
//  A. 原工作台完成一次真实排练，下载自带开场/收场原图的排练副本，并落盘三种变体；
//  B. 另一台空白工作台（全新浏览器配置 + 空媒体库）先有自己的排练，再打开核验通过的副本：
//     核验通过 -> 两张原图可打开、带时点 -> 出一张首尾校样（内嵌字节与索引摘要一致）；
//     点回本机已有排练：闸门消失、照常出校样；再点回好副本仍可出片；历史中共存两条；
//  C. 第三台空白工作台打开“缺收场”副本：排练身份与备注可核对、副本只供核查、出片禁用，
//     开场仍可打开，收场在空白媒体库中复现“原图目前无法打开。”；
//  D. 第四台空白工作台打开“混入另一轮图片”的副本：摘要归属核验拦截、出片禁用，
//     界面实际渲染的是混入的另一轮 PNG（720x480），但闸门明确判为不属于本次排练；
//  E. 第五台空白工作台打开旧的纯索引报单：条目与送刊判断可见、两张图均提示
//     “原图目前无法打开。”，身份可核对且仅供核查。
//
// 运行：npm run test:copy

import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openSession, waitFor, firstTake, root } from './session.mjs';
import { bytesToBase64 } from '../publish/copy.js';

const log = message => console.log('[copy-e2e] ' + message);
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

async function setInputFile(page, selector, filePath) {
  await page.send('DOM.enable');
  const document = await page.send('DOM.getDocument', { depth: -1, pierce: true });
  const found = await page.send('DOM.querySelector', { nodeId: document.root.nodeId, selector });
  assert.ok(found.nodeId > 0, '文件输入框未找到：' + selector);
  await page.send('DOM.setFileInputFiles', { files: [filePath], nodeId: found.nodeId });
}

async function installDownloadCapture(page, matcher, globalName) {
  await page.evaluate(`
    (() => {
      const originalClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (typeof this.download === 'string' && ${matcher}) {
          window.${globalName} = fetch(this.href).then(response => response.text());
          return;
        }
        return originalClick.call(this);
      };
    })()
  `);
}

async function downloadTextViaButton(page, buttonSelector, globalName, waitExpression) {
  await page.evaluate(`window.${globalName} = null; document.querySelector(${JSON.stringify(buttonSelector)}).click();`);
  await waitFor(page, waitExpression);
  return page.evaluate('window.' + globalName);
}

function extractPngDataUris(html) {
  const matches = [...html.matchAll(/data:image\/png;base64,([A-Za-z0-9+/=]+)/g)];
  return matches.map(match => Buffer.from(match[1], 'base64'));
}

async function gateState(page) {
  return page.evaluate(`(() => {
    const gate = document.querySelector('#copy-gate');
    return { mode: gate?.dataset.mode ?? null, hidden: gate?.hidden ?? true, text: gate?.textContent ?? '' };
  })()`);
}

async function buttonStates(page) {
  return page.evaluate(`({
    proof: document.querySelector('#head-tail-proof').disabled,
    sheet: document.querySelector('#print-sheet').disabled,
    save: document.querySelector('#save-receipt').disabled
  })`);
}

const fixtureDir = await mkdtemp(join(root, '.runtime', 'copy-e2e-'));
log('fixture 目录 ' + fixtureDir);
let sessionA;
let sessionB;
let sessionC;
let sessionD;
let sessionE;
let failed = false;

try {
  // ---------- A：原工作台录制并下载自包含副本 ----------
  sessionA = await openSession();
  await sessionA.page.evaluate("document.querySelector('[data-view-target=index]').click()");
  await waitFor(sessionA.page, firstTake + '?.result.ended==="finished" && document.querySelector("#run-message").dataset.status==="done"');
  const capturedA = await sessionA.page.evaluate(firstTake);
  assert.equal(capturedA.direction.from, 'wall');
  assert.equal(capturedA.direction.to, 'index');
  assert.notEqual(capturedA.images.before.media.digest, capturedA.images.after.media.digest);
  log('A 完成真实排练 ' + capturedA.id +
    '，开场 ' + capturedA.images.before.media.bytes + 'B / 收场 ' + capturedA.images.after.media.bytes + 'B');

  await installDownloadCapture(sessionA.page, "this.download.endsWith('.json')", '__copyJson');
  const copyJson = await downloadTextViaButton(sessionA.page, '#save-receipt', '__copyJson', '!!window.__copyJson');
  const copy = JSON.parse(copyJson);
  assert.equal(copy.kind, 'view-transition-ledger/take');
  assert.equal(copy.version, 1);
  assert.equal(copy.copy?.format, 'view-transition-ledger/rehearsal-copy');
  assert.ok(copy.copy.endpoints.before?.data, '副本缺少开场内嵌原图');
  assert.ok(copy.copy.endpoints.after?.data, '副本缺少收场内嵌原图');
  assert.equal(copy.copy.endpoints.before.digest, capturedA.images.before.media.digest);
  assert.equal(copy.copy.endpoints.after.digest, capturedA.images.after.media.digest);
  await writeFile(join(fixtureDir, 'happy.json'), copyJson);

  // 旧版纯索引报单（去掉 copy 段）：新工作台应复现“原图无法打开”，但身份可核对。
  const plainReceipt = JSON.stringify({ kind: copy.kind, version: copy.version, take: copy.take }, null, 2);
  await writeFile(join(fixtureDir, 'plain.json'), plainReceipt);

  // 缺收场的变体（换新 id，便于独立空白工作台核对身份）。
  const missingDoc = JSON.parse(copyJson);
  delete missingDoc.copy.endpoints.after;
  missingDoc.take.id = randomUUID();
  await writeFile(join(fixtureDir, 'missing.json'), JSON.stringify(missingDoc));

  // 混入另一轮图片的变体：用仓内原创版画 PNG 替换开场字节，保留登记摘要。
  const mixedDoc = JSON.parse(copyJson);
  const foreignImage = await readFile(join(root, 'art', 'marsh.png'));
  mixedDoc.copy.endpoints.before.data = bytesToBase64(new Uint8Array(foreignImage));
  mixedDoc.take.id = randomUUID();
  await writeFile(join(fixtureDir, 'mixed.json'), JSON.stringify(mixedDoc));

  const happyId = copy.take.id;
  const missingId = missingDoc.take.id;
  const mixedId = mixedDoc.take.id;
  const beforeAt = Math.round(copy.take.images.before.at);
  const afterAt = Math.round(copy.take.images.after.at);
  await sessionA.close();
  sessionA = null;
  log('A 副本与三种异常变体已落盘（时点 ' + beforeAt + ' / ' + afterAt + ' ms）');

  // ---------- B：空白工作台（自带一条本机排练）+ 核验通过的副本 ----------
  sessionB = await openSession();
  const pageB = sessionB.page;

  // 该空白工作台自己的已有排练。
  await pageB.evaluate("document.querySelector('[data-view-target=index]').click()");
  await waitFor(pageB, firstTake + '?.result.ended==="finished"');
  const nativeB = await pageB.evaluate(firstTake);
  log('B 本机已有排练 ' + nativeB.id);

  // 打开核验通过的副本。
  await setInputFile(pageB, '#open-receipt', join(fixtureDir, 'happy.json'));
  await waitFor(pageB, "document.querySelector('#copy-gate')?.dataset.mode==='verified'");
  const gateHappy = await gateState(pageB);
  assert.equal(gateHappy.mode, 'verified');
  assert.equal(gateHappy.hidden, false);
  assert.match(gateHappy.text, /核验通过/);
  assert.match(gateHappy.text, /开场/);
  assert.match(gateHappy.text, /收场/);
  assert.match(gateHappy.text, /确属这次排练/);
  assert.match(gateHappy.text, new RegExp(happyId));
  assert.match(gateHappy.text, /两张端点原图均可打开并已标明时点/);

  await waitFor(pageB, `[...document.querySelectorAll('.exposure-tile[data-exposure] img')].every(img => img.naturalWidth > 0)`);
  const shotsHappy = await pageB.evaluate(`(() => ['before','after'].map(key => {
    const figure = document.querySelector('.exposure-tile[data-exposure="' + key + '"]');
    const img = figure.querySelector('img');
    return {
      key,
      hasImg: Boolean(img),
      naturalWidth: img?.naturalWidth ?? 0,
      naturalHeight: img?.naturalHeight ?? 0,
      caption: figure.querySelector('figcaption').textContent
    };
  }))()`);
  assert.deepEqual(shotsHappy.map(s => s.key), ['before', 'after']);
  for (const shot of shotsHappy) {
    assert.ok(shot.hasImg, shot.key + ' 原图 <img> 未渲染');
    assert.ok(shot.naturalWidth >= 700, shot.key + ' 原图未真正解码（width=' + shot.naturalWidth + '）');
    assert.ok(shot.naturalHeight >= 400, shot.key + ' 原图高度异常');
  }
  assert.match(shotsHappy[0].caption, new RegExp('开场（离场） · 时点 ' + beforeAt + ' ms'));
  assert.match(shotsHappy[1].caption, new RegExp('收场（抵达） · 时点 ' + afterAt + ' ms'));
  log('B 两张端点原图均已打开，题签时点为 ' + beforeAt + ' / ' + afterAt + ' ms');

  const buttonsHappy = await buttonStates(pageB);
  assert.equal(buttonsHappy.proof, false, '核验通过后首尾校样按钮应可用');
  assert.equal(buttonsHappy.sheet, false, '核验通过后样张按钮应可用');
  const happyBadge = await pageB.evaluate(`document.querySelector('.history-entry[data-take="${happyId}"] .copy-badge')?.textContent ?? null`);
  assert.equal(happyBadge, '副本已核验');

  // 出一张首尾校样并校验内嵌的是 byte-for-byte 的两张原图。
  await installDownloadCapture(pageB, "this.download.startsWith('首尾校样-') && this.download.endsWith('.html')", '__proofHtml');
  const proofHappy = await downloadTextViaButton(pageB, '#head-tail-proof', '__proofHtml', '!!window.__proofHtml');
  assert.equal((proofHappy.match(/data-panel="opening"/g) ?? []).length, 1);
  assert.equal((proofHappy.match(/data-panel="closing"/g) ?? []).length, 1);
  const proofImages = extractPngDataUris(proofHappy);
  assert.equal(proofImages.length, 2, '首尾校样必须恰好内嵌两张原图');
  assert.equal(sha256(proofImages[0]), copy.copy.endpoints.before.digest);
  assert.equal(sha256(proofImages[1]), copy.copy.endpoints.after.digest);
  assert.ok(proofHappy.includes('时点 ' + beforeAt + ' ms'), '校样缺少开场时点：' + beforeAt);
  assert.ok(proofHappy.includes('时点 ' + afterAt + ' ms'), '校样缺少收场时点：' + afterAt);
  assert.match(proofHappy, /开场/);
  assert.match(proofHappy, /收场/);
  assert.match(proofHappy, /一张首尾校样/);
  assert.match(proofHappy, /核验通过/);
  log('B 已生成首尾校样，两张内嵌 PNG 摘要与副本索引一致');

  // 已有本机排练：点回它，闸门消失，仍可正常出首尾校样。
  await pageB.evaluate(`document.querySelector('.history-entry[data-take="${nativeB.id}"]').click()`);
  await waitFor(pageB, "document.querySelector('#copy-gate').hidden===true");
  const nativeButtons = await buttonStates(pageB);
  assert.equal(nativeButtons.proof, false, '已有本机排练必须可照常打开并出校样');
  assert.equal(nativeButtons.sheet, false);
  const proofNative = await downloadTextViaButton(pageB, '#head-tail-proof', '__proofHtml', '!!window.__proofHtml');
  const nativeImages = extractPngDataUris(proofNative);
  assert.equal(nativeImages.length, 2);
  assert.equal(sha256(nativeImages[0]), nativeB.images.before.media.digest);
  assert.equal(sha256(nativeImages[1]), nativeB.images.after.media.digest);
  log('B 已有本机排练照常打开并出了首尾校样');

  // 已核验的好副本仍在历史中，可重新选中并出片；两条排练共存。
  await pageB.evaluate(`document.querySelector('.history-entry[data-take="${happyId}"]').click()`);
  await waitFor(pageB, "document.querySelector('#copy-gate')?.dataset.mode==='verified'");
  assert.equal((await buttonStates(pageB)).proof, false);
  const historyCountB = await pageB.evaluate(`document.querySelectorAll('#run-history .history-entry').length`);
  assert.equal(historyCountB, 2, '本机排练 + 核验副本应共存');
  log('B 历史中本机排练与好副本共存，好副本可重新审片');

  await sessionB.close();
  sessionB = null;

  // ---------- C：空白工作台打开“缺收场”副本 ----------
  sessionC = await openSession();
  const pageC = sessionC.page;
  await setInputFile(pageC, '#open-receipt', join(fixtureDir, 'missing.json'));
  await waitFor(pageC, "document.querySelector('#copy-gate')?.dataset.mode==='inspection'");
  const gateMissing = await gateState(pageC);
  assert.equal(gateMissing.mode, 'inspection');
  assert.equal(gateMissing.hidden, false);
  assert.match(gateMissing.text, /仅供核查/);
  assert.match(gateMissing.text, /开场/);
  assert.match(gateMissing.text, /收场缺少实拍原图/);
  assert.match(gateMissing.text, /仍可核对这份副本的排练条目与送刊判断/);
  assert.match(gateMissing.text, /已有的排练可照常打开/);
  assert.match(gateMissing.text, new RegExp(missingId));
  const buttonsMissing = await buttonStates(pageC);
  assert.equal(buttonsMissing.proof, true, '缺图副本必须禁止出首尾校样');
  assert.equal(buttonsMissing.sheet, true, '缺图副本必须禁止下载样张');

  // 开场字节随副本携带且通过接口写入了空白媒体库：仍可打开并带时点。
  await waitFor(pageC, `document.querySelector('.exposure-tile[data-exposure="before"] img')?.naturalWidth >= 700`);
  // 收场在这台空白工作台没有任何字节：走到既有错误占位文案。
  await waitFor(pageC, `document.querySelector('.exposure-tile[data-exposure="after"]')?.textContent.includes('原图目前无法打开。') === true`);
  const tilesMissing = await pageC.evaluate(`(() => ['before','after'].map(key => {
    const figure = document.querySelector('.exposure-tile[data-exposure="' + key + '"]');
    const img = figure.querySelector('img');
    return {
      key,
      naturalWidth: img?.naturalWidth ?? 0,
      text: figure.textContent,
      caption: figure.querySelector('figcaption').textContent
    };
  }))()`);
  const beforeMissing = tilesMissing.find(tile => tile.key === 'before');
  const afterMissing = tilesMissing.find(tile => tile.key === 'after');
  assert.ok(beforeMissing.naturalWidth >= 700, '缺图副本的开场原图应仍可打开');
  assert.match(beforeMissing.caption, new RegExp('开场（离场） · 时点 ' + beforeAt + ' ms'));
  assert.ok(afterMissing.text.includes('原图目前无法打开。'), '缺少收场的空白工作台应显示基线错误文案');
  assert.match(afterMissing.caption, new RegExp('收场（抵达） · 时点 ' + afterAt + ' ms'));
  log('C 缺一张副本：身份与备注可核对，开场可打开，收场提示原图无法打开，出片已禁用');

  await sessionC.close();
  sessionC = null;

  // ---------- D：空白工作台打开“混入另一轮图片”的副本 ----------
  sessionD = await openSession();
  const pageD = sessionD.page;
  await setInputFile(pageD, '#open-receipt', join(fixtureDir, 'mixed.json'));
  await waitFor(pageD, "document.querySelector('#copy-gate')?.dataset.mode==='inspection'");
  const gateMixed = await gateState(pageD);
  assert.match(gateMixed.text, /仅供核查/);
  assert.match(gateMixed.text, /另一轮/);
  assert.match(gateMixed.text, new RegExp(mixedId));
  assert.equal((await buttonStates(pageD)).proof, true);
  await waitFor(pageD, `document.querySelector('.copy-check[data-endpoint="before"][data-state="bad"]') !== null`);
  // 混入的 marsh.png 是 720x480：data URL 兜底让它确实显示出来，但归属核验判失败。
  await waitFor(pageD, `document.querySelector('.exposure-tile[data-exposure="before"] img')?.naturalWidth === 720`);
  const mixedTile = await pageD.evaluate(`(() => {
    const img = document.querySelector('.exposure-tile[data-exposure="before"] img');
    return { width: img?.naturalWidth ?? 0, height: img?.naturalHeight ?? 0 };
  })()`);
  assert.equal(mixedTile.width, 720);
  assert.equal(mixedTile.height, 480);
  log('D 混图副本：另一轮 PNG 虽被渲染，但摘要归属核验拦截，校样入口禁用');

  await sessionD.close();
  sessionD = null;

  // ---------- E：空白工作台打开旧版纯索引报单，复现基线症状 ----------
  sessionE = await openSession();
  const pageE = sessionE.page;
  await setInputFile(pageE, '#open-receipt', join(fixtureDir, 'plain.json'));
  await waitFor(pageE, "document.querySelector('#copy-gate')?.dataset.mode==='inspection'");
  await waitFor(pageE, `[...document.querySelectorAll('#exposures .exposure-tile')].some(figure => figure.textContent.includes('原图目前无法打开。'))`);
  const cState = await pageE.evaluate(`(() => {
    const gate = document.querySelector('#copy-gate');
    return {
      mode: gate.dataset.mode,
      gateText: gate.textContent,
      tiles: [...document.querySelectorAll('#exposures .exposure-tile')].map(figure => figure.textContent),
      proofDisabled: document.querySelector('#head-tail-proof').disabled,
      decision: document.querySelector('.print-decision')?.dataset.status ?? null,
      decisionText: document.querySelector('.print-decision')?.textContent ?? ''
    };
  })()`);
  assert.equal(cState.mode, 'inspection');
  assert.match(cState.gateText, new RegExp(happyId));
  assert.match(cState.gateText, /仅供核查/);
  assert.ok(cState.tiles.some(text => text.includes('原图目前无法打开。')), '旧报单在空白工作台应提示原图无法打开');
  assert.equal(cState.proofDisabled, true);
  assert.ok(['release', 'revise'].includes(cState.decision), '送刊判断仍应渲染');
  assert.match(cState.decisionText, /可送刊|需补拍/);
  log('E 旧报单在空白工作台：条目与送刊判断可见，原图无法打开，身份可核对且仅供核查');

  await sessionE.close();
  sessionE = null;

  await rm(fixtureDir, { recursive: true, force: true });
  console.log(JSON.stringify({
    verified: 'self-contained copy with opening/closing originals and time points; verified on blank workbench; one head-tail proof with byte-identical PNGs; missing/foreign/legacy copies inspection-only on separate blank workbenches; existing local takes keep working',
    happyTake: happyId,
    missingTake: missingId,
    mixedTake: mixedId,
    timePoints: { before: beforeAt, after: afterAt },
    fixtureDirRemoved: true
  }, null, 2));
} catch (error) {
  failed = true;
  console.error('[copy-e2e] FAILED');
  console.error(error);
  console.error('保留夹具目录以便排查：' + fixtureDir);
  process.exitCode = 1;
} finally {
  await Promise.all([sessionA, sessionB, sessionC, sessionD, sessionE].map(session =>
    session?.close().catch(() => {})));
  if (!failed) {
    await rm(fixtureDir, { recursive: true, force: true }).catch(() => {});
  }
}
