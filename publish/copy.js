
// 排练副本（portable rehearsal copy）：把开场、收场两张实拍原图以 base64 带进报单，
// 使同一份文件可以在任意空白本机工作台打开，并通过内容摘要证明图片确属本次排练。
// 本模块同时运行在浏览器与 Node（测试 / 本机服务）中，只使用 Web Crypto 等通用能力。

import { decodeReceipt, normalizeTake } from './receipt.js';

export const receiptKind = 'view-transition-ledger/take';
export const copyFormat = 'view-transition-ledger/rehearsal-copy';
export const copyVersion = 1;

// 交接副本允许的最大文件体积（两张 1300×900 实拍 PNG 的 base64 后仍远小于此）。
export const maxCopyBytes = 32 * 1024 * 1024;

const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const base64Chunk = 8192;

// 开场 = 换场起点（录制中的 before / 离场画面）；收场 = 换场终点（after / 抵达画面）。
export const endpointRoles = Object.freeze({
  before: Object.freeze({ key: 'before', role: 'opening', zh: '开场', stage: '离场' }),
  after: Object.freeze({ key: 'after', role: 'closing', zh: '收场', stage: '抵达' })
});
export const endpointKeys = Object.freeze(['before', 'after']);

export function roleOf(key) {
  return endpointRoles[key] ?? null;
}

export function timePointText(at) {
  const value = Number.isFinite(at) ? Math.round(at) : 0;
  return '时点 ' + value + ' ms';
}

export function isPngBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < pngSignature.length) {
    return false;
  }
  for (let i = 0; i < pngSignature.length; i += 1) {
    if (bytes[i] !== pngSignature[i]) {
      return false;
    }
  }
  return true;
}

export function pngDimensions(bytes) {
  if (!isPngBytes(bytes) || bytes.length < 24) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export function bytesToBase64(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < input.length; i += base64Chunk) {
    const chunk = input.subarray(i, Math.min(i + base64Chunk, input.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(data) {
  const text = String(data ?? '')
    .replace(/^data:image\/png;base64,/i, '')
    .replace(/\s+/g, '');
  if (!text || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new Error('图片 base64 数据无效。');
  }
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function sha256Hex(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return [...new Uint8Array(digest)]
    .map(value => value.toString(16).padStart(2, '0'))
    .join('');
}

function toBytes(payload) {
  if (payload instanceof Uint8Array) {
    return payload;
  }
  if (payload instanceof ArrayBuffer) {
    return new Uint8Array(payload);
  }
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  throw new Error('副本图片必须是 PNG 字节。');
}

/**
 * 把一次排练打包成自包含副本文档。
 * payloads: { before: PNG bytes, after: PNG bytes }；缺省的端点不会写入，
 * 得到的副本在核验时会被判定为“首尾缺一”。
 */
export async function createCopyDocument(take, payloads = {}) {
  const normalized = normalizeTake(take);
  const endpoints = {};
  for (const key of endpointKeys) {
    const role = endpointRoles[key];
    const shot = normalized.images[key];
    const payload = payloads[key];
    if (payload === undefined || payload === null) {
      continue;
    }
    if (!shot?.media) {
      throw new Error(role.zh + '画面没有报单索引，不能写入副本。');
    }
    const bytes = toBytes(payload);
    if (!isPngBytes(bytes)) {
      throw new Error(role.zh + '原图不是有效的 PNG。');
    }
    const digest = await sha256Hex(bytes);
    if (digest !== shot.media.digest) {
      throw new Error(role.zh + '原图摘要与报单索引不一致，不能打包为同一份排练副本。');
    }
    const size = pngDimensions(bytes);
    endpoints[key] = {
      key,
      digest,
      bytes: bytes.length,
      width: size?.width ?? shot.media.width,
      height: size?.height ?? shot.media.height,
      data: bytesToBase64(bytes)
    };
  }
  return {
    kind: receiptKind,
    version: 1,
    take: normalized,
    copy: { format: copyFormat, version: copyVersion, endpoints }
  };
}

export async function encodeCopy(take, payloads = {}) {
  return JSON.stringify(await createCopyDocument(take, payloads), null, 2);
}

async function endpointCheck(key, shot, asset) {
  const role = endpointRoles[key];
  const check = {
    key,
    zh: role.zh,
    stage: role.stage,
    at: shot?.at ?? null,
    indexed: Boolean(shot?.media),
    embedded: Boolean(asset && typeof asset.data === 'string' && asset.data.length > 0),
    present: false,
    png: false,
    digestMatch: false,
    bytesMatch: false,
    dimensionsMatch: false,
    actualDigest: null,
    actualWidth: null,
    actualHeight: null,
    problems: []
  };
  if (!shot?.media) {
    check.problems.push({ code: 'no-index', detail: role.zh + '在排练报单中没有画面索引。' });
    return check;
  }
  if (!check.embedded) {
    check.problems.push({ code: 'missing', detail: role.zh + '缺少实拍原图，副本未携带这一端的图片。' });
    return check;
  }
  try {
    const bytes = base64ToBytes(asset.data);
    check.present = true;
    check.png = isPngBytes(bytes);
    if (!check.png) {
      check.problems.push({ code: 'not-png', detail: role.zh + '携带的图片不是有效的 PNG。' });
      return check;
    }
    const digest = await sha256Hex(bytes);
    const size = pngDimensions(bytes);
    check.actualDigest = digest;
    check.actualWidth = size?.width ?? null;
    check.actualHeight = size?.height ?? null;
    check.bytesMatch = bytes.length === shot.media.bytes;
    check.dimensionsMatch = Boolean(size && size.width === shot.media.width && size.height === shot.media.height);
    check.digestMatch = digest === shot.media.digest;
    if (!check.digestMatch) {
      check.problems.push({
        code: 'foreign',
        detail: role.zh + '原图摘要 ' + digest.slice(0, 16) + ' 与报单登记的 ' +
          shot.media.digest.slice(0, 16) + ' 不一致，疑似混入另一轮排练的图片。'
      });
    }
    if (!check.bytesMatch) {
      check.problems.push({ code: 'size-bytes', detail: role.zh + '原图字节数与报单索引不一致。' });
    }
    if (!check.dimensionsMatch) {
      check.problems.push({ code: 'size-dimensions', detail: role.zh + '原图尺寸与报单索引不一致。' });
    }
  } catch (error) {
    check.problems.push({ code: 'undecodable', detail: role.zh + '原图无法解码：' + (error?.message ?? error) });
  }
  return check;
}

function flattenReasons(endpoints) {
  const reasons = [];
  for (const key of endpointKeys) {
    const check = endpoints[key];
    for (const problem of check.problems) {
      reasons.push({ key, zh: check.zh, code: key + '-' + problem.code, label: check.zh + '原图核验', detail: problem.detail });
    }
    if (check.present && !check.digestMatch && !check.problems.some(p => p.code === 'foreign')) {
      reasons.push({
        key, zh: check.zh, code: key + '-foreign',
        label: check.zh + '混入其他轮次图片',
        detail: '内嵌图片与本次排练索引的 SHA-256 不一致。'
      });
    }
  }
  return reasons;
}

/**
 * 核验一份副本（或只有报单、没有内嵌图片的旧报单）。
 * 结构与排练身份始终由 decodeReceipt 先校验；这里只判定首尾原图的齐全与归属。
 * 返回 mode: 'verified'（两张齐全且摘要、字节、尺寸一致）或 'inspection'（只供核查）。
 */
export async function verifyCopy(take, copySection = null) {
  const endpoints = {};
  for (const key of endpointKeys) {
    const shot = take.images[key];
    const asset = copySection?.endpoints?.[key] ?? null;
    endpoints[key] = await endpointCheck(key, shot, asset);
  }
  const reasons = flattenReasons(endpoints);
  const complete = endpointKeys.every(key => {
    const check = endpoints[key];
    return check.present && check.png && check.digestMatch && check.bytesMatch && check.dimensionsMatch;
  });
  return {
    id: take.id,
    mode: complete ? 'verified' : 'inspection',
    complete,
    format: copySection?.format === copyFormat ? copyFormat : null,
    endpoints,
    reasons
  };
}

/** 打开并核验一份报单 / 副本文本。身份无效时抛错；图片异常时返回 inspection 核验结果。 */
export async function openCopy(raw) {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
  const parsed = JSON.parse(text);
  // 复用报单的严格身份与结构校验（kind / version / 排练身份 / 帧与画面索引）。
  const take = decodeReceipt(text);
  const copySection = parsed && typeof parsed === 'object' && parsed.copy && typeof parsed.copy === 'object'
    ? parsed.copy
    : null;
  const attestation = await verifyCopy(take, copySection);
  return { take, copy: copySection, document: parsed, attestation };
}

/**
 * 出片闸门：没有核验记录的是本机自己录制 / 已有的排练，照常开放；
 * 外来副本只有 verified 才允许继续审片并出首尾校样。
 */
export function proofAllowed(attestation) {
  return !attestation || attestation.mode === 'verified';
}

export function copyGateMode(attestation) {
  return attestation ? attestation.mode : 'local';
}

export function embeddedDataUrl(copySection, key) {
  const asset = copySection?.endpoints?.[key];
  return asset && typeof asset.data === 'string' && asset.data
    ? 'data:image/png;base64,' + asset.data
    : null;
}

/**
 * 选择一张端点截图的可打开来源：
 * 1) 已写入本机媒体库且摘要命中的，走标准 /media 内容寻址地址（与录制截图同路径）；
 * 2) 否则使用副本内嵌的 data URL（离线 / 静态托管也能打开）；
 * 3) 最后退回报单索引地址，失败时界面显示“原图目前无法打开。”。
 */
export function resolveShotSource(shot, copySection = null, readyDigests = new Set()) {
  const digest = shot?.media?.digest;
  if (digest && readyDigests.has(digest)) {
    return shot.media.url;
  }
  if (shot?.key && endpointKeys.includes(shot.key)) {
    const dataUrl = embeddedDataUrl(copySection, shot.key);
    if (dataUrl) {
      return dataUrl;
    }
  }
  return shot?.media?.url ?? '';
}

// 便于测试与外部脚本按常见命名引用的别名。
export const packCopy = encodeCopy;
export const inspectCopy = openCopy;
export const evaluateCopy = verifyCopy;
