
// 一张首尾校样：只含开场（before）与收场（after）两张实拍原图，
// 每张图都带排练相对时点、摘要与尺寸；图片以原始 PNG 字节的 data URI 内嵌，
// 校样 HTML 本身就是可离线打开 / 打印的单一交付物。

import { endpointKeys, endpointRoles, bytesToBase64 } from './copy.js';
import { describePlate, describeView } from '../gallery/catalog.js';
import { routeLabel } from '../gallery/state.js';
import { displayDisposition } from './gate.js';

function escaped(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const clockTime = value => {
  if (!Number.isFinite(value)) {
    return '';
  }
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).format(new Date(value));
};

/**
 * 收集首尾两个面板。resolveSource(ownerTake, shot) 由工作台提供，
 * 通常返回本机 /media 地址或副本内嵌 data URL。
 */
export function collectHeadTailPanels(take, resolveSource) {
  return endpointKeys.map(key => {
    const role = endpointRoles[key];
    const shot = take.images[key];
    const viewId = key === 'before' ? take.direction.from : take.direction.to;
    if (!shot?.media) {
      return {
        key,
        panel: role.role,
        zh: role.zh,
        stage: role.stage,
        title: role.zh + ' · ' + role.stage + '（' + describeView(viewId) + '）',
        at: shot?.at ?? null,
        present: false,
        source: null,
        dataUrl: null,
        problem: '报单缺少' + role.zh + '实拍原图索引。',
        digest: null,
        width: null,
        height: null,
        bytes: null
      };
    }
    return {
      key,
      panel: role.role,
      zh: role.zh,
      stage: role.stage,
      title: role.zh + ' · ' + role.stage + '（' + describeView(viewId) + '）',
      at: shot.at,
      requestedAt: shot.media.requestedAt ?? null,
      completedAt: shot.media.completedAt ?? null,
      digest: shot.media.digest,
      width: shot.media.width,
      height: shot.media.height,
      bytes: shot.media.bytes,
      present: true,
      source: typeof resolveSource === 'function' ? resolveSource(take, shot) : shot.media.url,
      dataUrl: null,
      problem: null
    };
  });
}

/** 把每个面板的原图读成 byte-for-byte 的 PNG data URI；失败时留下 problem。 */
export async function embedPanelOriginals(panels) {
  return Promise.all(panels.map(async panel => {
    if (!panel.present) {
      return panel;
    }
    try {
      if (typeof panel.source === 'string' && panel.source.startsWith('data:image/png')) {
        panel.dataUrl = panel.source;
        return panel;
      }
      const response = await fetch(panel.source);
      if (!response.ok) {
        throw new Error('HTTP ' + response.status);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      panel.bytesRead = bytes.length;
      panel.dataUrl = 'data:image/png;base64,' + bytesToBase64(bytes);
      return panel;
    } catch {
      panel.dataUrl = null;
      panel.problem = panel.zh + '原图目前无法打开。';
      return panel;
    }
  }));
}

function proofFigure(panel) {
  const timing = '<span class="timepoint">时点 ' + Math.round(Number.isFinite(panel.at) ? panel.at : 0) + ' ms</span>';
  const identity = panel.digest
    ? '<small>原图 sha256 ' + escaped(panel.digest.slice(0, 20)) + '… · ' +
      panel.width + '×' + panel.height + ' · ' + panel.bytes + ' 字节</small>'
    : '';
  const clock = panel.completedAt
    ? '<small>实拍完成于 ' + escaped(clockTime(panel.completedAt)) + '</small>'
    : '';
  const body = panel.dataUrl
    ? '<img alt="' + escaped(panel.title + '实拍原图') + '" src="' + escaped(panel.dataUrl) +
      '" width="' + panel.width + '" height="' + panel.height + '">'
    : '<p class="notice">' + escaped(panel.problem ?? '原图目前无法打开。') + '</p>';
  return '<figure class="proof-figure" data-panel="' + escaped(panel.panel) + '" data-endpoint="' + escaped(panel.key) + '">' +
    '<div class="figure-head"><h3>' + escaped(panel.title) + '</h3>' + timing + '</div>' +
    body + '<figcaption>' + timing + identity + clock + '</figcaption></figure>';
}

function dispositionItems(verdict) {
  if (!verdict?.disposition?.length) {
    return '<li>开场与收场端点齐全，题签、版芯与选图满足工作稿出样条件。</li>';
  }
  return verdict.disposition.map(item =>
    '<li><strong>' + escaped(item.label) + '</strong> · ' + escaped(item.detail) + '</li>').join('');
}

function verificationLine(attestation) {
  if (!attestation) {
    return '<p class="verify-line local">本机工作台排练 · 两张端点原图由本机内容寻址媒体库提供。</p>';
  }
  if (attestation.mode === 'verified') {
    return '<p class="verify-line ok" data-copy-mode="verified">副本核验通过：开场与收场两张实拍原图齐全，' +
      '内嵌 PNG 的 SHA-256 与报单索引一致，确属这次排练。</p>';
  }
  const problems = attestation.reasons.map(reason => '<li>' + escaped(reason.detail) + '</li>').join('');
  return '<div class="verify-line bad" data-copy-mode="inspection"><p>副本仅供核查：首尾原图未通过齐全性 / 归属核验，' +
    '本页不构成可送刊校样。</p><ul>' + problems + '</ul></div>';
}

export function formatHeadTailProof({ take, verdict, panels, attestation = null, generatedAt = Date.now() }) {
  const route = routeLabel(take.direction);
  const title = describePlate(take.context.plate);
  const status = displayDisposition(verdict ?? { state: 'revise', disposition: [] });
  const figures = panels.map(proofFigure).join('');
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escaped(title + ' · 首尾校样')}</title>
<style>
  body { max-width: 1080px; margin: auto; padding: 2.4rem 1.2rem; color: #172f34; background: #f3eee1; font: 16px/1.55 system-ui, "Microsoft YaHei", sans-serif; }
  header { border-bottom: 2px solid #adb5aa; padding-bottom: 1rem; margin-bottom: 1rem; }
  .eyebrow { color: #496459; letter-spacing: .18em; font-size: .74rem; margin: 0 0 .35rem; }
  h1 { line-height: 1.18; margin: .2rem 0; font-size: clamp(1.7rem, 3vw, 2.5rem); }
  header p { color: #405952; margin: .25rem 0; }
  .identity { font-size: .82rem; overflow-wrap: anywhere; }
  .verify-line { margin: .8rem 0 0; padding: .65rem .85rem; border-radius: 6px; font-size: .84rem; }
  .verify-line.ok { background: #e3ebd8; border: 1px solid #9baf91; color: #2d4e36; }
  .verify-line.local { background: #eef0e6; border: 1px solid #d5ddce; color: #49605b; }
  .verify-line.bad { background: #f2e4dc; border: 1px solid #d3a08d; color: #9d3e2a; }
  .verify-line ul { margin: .35rem 0 0; padding-inline-start: 1.2rem; }
  .proof-sheet { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 430px), 1fr)); gap: 1.1rem; align-items: start; margin: 1.1rem 0; }
  .proof-figure { margin: 0; padding: .8rem; border: 1px solid #afb8ab; background: #faf7eb; border-radius: 7px; break-inside: avoid; }
  .figure-head { display: flex; justify-content: space-between; align-items: baseline; gap: .6rem; flex-wrap: wrap; margin-bottom: .5rem; }
  .figure-head h3 { font-size: 1.02rem; }
  .timepoint { font-weight: 700; color: #2d4e36; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .proof-figure img { display: block; width: 100%; height: auto; border: 1px solid #d5ddce; border-radius: 3px; background: #fff; }
  figcaption { display: grid; gap: .18rem; padding-top: .5rem; color: #496459; font-size: .78rem; }
  small { color: #6a7d72; overflow-wrap: anywhere; }
  .notice { color: #933a28; margin: 0; }
  section.records { margin-top: 1.2rem; }
  section.records h2 { font-size: 1.15rem; margin-bottom: .4rem; }
  .records ul { margin: 0; padding-inline-start: 1.3rem; font-size: .86rem; }
  footer { margin-top: 1.6rem; padding-top: .8rem; border-top: 1px solid #adb5aa; font-size: .78rem; color: #496459; overflow-wrap: anywhere; }
  @media print { body { padding: .4cm; background: #fff; } .proof-figure { box-shadow: none; } }
</style>
<main>
<header>
  <p class="eyebrow">ViewTransitionLedger · 首尾校样（一张）</p>
  <h1>${escaped(title)}</h1>
  <p>${escaped(route)} · 送刊判断：${escaped(status)}</p>
  <p class="identity">排练身份 ${escaped(take.id)} · 记录时点 ${escaped(new Date(take.created).toISOString())}</p>
  ${verificationLine(attestation)}
</header>
<section class="proof-sheet" aria-label="开场与收场实拍原图">
${figures}
</section>
<section class="records">
  <h2>送刊判断依据</h2>
  <ul>${dispositionItems(verdict)}</ul>
</section>
<footer>本页为一张首尾校样，仅含开场（${escaped(panels[0]?.title ?? 'before')}）与收场（${escaped(panels[1]?.title ?? 'after')}）两张实拍原图，时点标注于各图题签。<br>
由 ViewTransitionLedger 本机工作台于 ${escaped(new Date(generatedAt).toISOString())} 生成。</footer>
</main>
</html>`;
}
