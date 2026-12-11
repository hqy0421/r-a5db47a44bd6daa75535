
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  encodeCopy, openCopy, verifyCopy, proofAllowed,
  bytesToBase64, base64ToBytes, resolveShotSource, endpointKeys
} from '../publish/copy.js';
import { encodeReceipt } from '../publish/receipt.js';
import {
  collectHeadTailPanels, embedPanelOriginals, formatHeadTailProof
} from '../publish/proof.js';
import { assessPublication } from '../publish/gate.js';
import { ReviewLibrary } from '../review/library.js';
import { startServer } from '../local/server.mjs';
import { root } from './session.mjs';

const digestOf = bytes => createHash('sha256').update(bytes).digest('hex');

async function pngAsset(name) {
  const image = await readFile(join(root, 'art', name + '.png'));
  return { image, digest: digestOf(image), width: 720, height: 480, bytes: image.length };
}

function layoutFor(plate, view, fit) {
  const area = { x: 2, y: 40, width: 800, height: 420 };
  const art = { x: 3, y: 45, width: 200, height: 75 };
  const caption = { x: 3, y: 122, width: 90, height: 22 };
  return {
    plate, view, format: 'flow', window: { width: 1200, height: 800, scale: 1 },
    scroll: { x: 0, y: 0 }, art, visibleArt: art, caption, visibleCaption: caption, viewBox: area,
    titleForeground: 'rgb(22, 29, 30)', titleBackground: 'rgb(254, 253, 245)',
    fit, intrinsic: { width: 720, height: 480 }
  };
}

async function fixtureTake(overrides = {}) {
  const before = await pngAsset('estuary');
  const after = await pngAsset('harbor');
  const context = {
    view: 'wall', plate: 'estuary', paper: 'ivory', format: 'flow',
    shared: true, recipe: 'editorial', scroll: { left: 0, top: 0 }
  };
  const media = asset => ({
    requestedAt: 100, completedAt: 200,
    digest: asset.digest, url: '/media/' + asset.digest + '.png',
    bytes: asset.bytes, width: asset.width, height: asset.height
  });
  const take = {
    id: 'e3791533-da10-4d3a-8835-4c3d60a984f1',
    created: 1500000000000,
    direction: { from: 'wall', to: 'index' },
    context,
    result: { mode: 'native', ended: 'finished' },
    images: {
      before: { key: 'before', at: 12, observedThrough: 30, error: null, layout: layoutFor('estuary', 'wall', 'cover'), media: media(before) },
      after: { key: 'after', at: 630, observedThrough: 650, error: null, layout: layoutFor('estuary', 'index', 'contain'), media: media(after) }
    },
    frames: [
      { index: 0, at: 100, gap: 16, phase: 'play', layers: { 'folio-stage': { old: { opacity: .8 } } }, layout: layoutFor('estuary', 'wall', 'cover') }
    ],
    events: [{ phase: 'ready', at: 93 }, { phase: 'finished', at: 600 }],
    notes: [],
    elapsed: 680,
    ...overrides
  };
  return { take, before, after };
}

test('copy packs the opening and closing originals and verification proves they belong to the take', async () => {
  const { take, before, after } = await fixtureTake();
  const raw = await encodeCopy(take, { before: before.image, after: after.image });
  const document = JSON.parse(raw);
  assert.equal(document.kind, 'view-transition-ledger/take');
  assert.equal(document.version, 1);
  assert.equal(document.copy.format, 'view-transition-ledger/rehearsal-copy');
  assert.ok(Buffer.from(base64ToBytes(document.copy.endpoints.before.data)).equals(before.image));
  assert.ok(Buffer.from(base64ToBytes(document.copy.endpoints.after.data)).equals(after.image));

  const opened = await openCopy(raw);
  assert.equal(opened.take.id, take.id);
  assert.equal(opened.attestation.mode, 'verified');
  assert.equal(opened.attestation.complete, true);
  assert.equal(proofAllowed(opened.attestation), true);
  for (const key of endpointKeys) {
    const check = opened.attestation.endpoints[key];
    assert.equal(check.present, true);
    assert.equal(check.png, true);
    assert.equal(check.digestMatch, true);
    assert.equal(check.bytesMatch, true);
    assert.equal(check.dimensionsMatch, true);
  }
  assert.equal(opened.attestation.endpoints.before.zh, '开场');
  assert.equal(opened.attestation.endpoints.after.zh, '收场');
});

test('a copy missing one endpoint keeps its identity but is inspection-only and blocks the proof gate', async () => {
  const { take, before } = await fixtureTake();
  const raw = await encodeCopy(take, { before: before.image });
  const opened = await openCopy(raw);
  assert.equal(opened.attestation.mode, 'inspection');
  assert.equal(opened.attestation.complete, false);
  assert.equal(proofAllowed(opened.attestation), false);
  assert.equal(opened.attestation.endpoints.before.present, true);
  assert.equal(opened.attestation.endpoints.after.present, false);
  const detail = JSON.stringify(opened.attestation.reasons);
  assert.match(detail, /收场/);
  assert.match(detail, /缺少/);
  // 排练身份仍然完整可读。
  assert.equal(opened.take.id, take.id);
  assert.equal(opened.take.context.plate, 'estuary');
  assert.equal(opened.take.direction.from, 'wall');
  assert.equal(opened.take.direction.to, 'index');
});

test('an image swapped in from another round fails the digest binding and is flagged foreign', async () => {
  const { take, before, after } = await fixtureTake();
  const foreign = await pngAsset('marsh');
  const raw = await encodeCopy(take, { before: before.image, after: after.image });
  const document = JSON.parse(raw);
  // 模拟交接副本时混入另一轮的图：只替换内嵌字节，保留报单登记摘要。
  document.copy.endpoints.before.data = bytesToBase64(foreign.image);
  const tampered = JSON.stringify(document);
  const opened = await openCopy(tampered);
  assert.equal(opened.attestation.mode, 'inspection');
  const beforeCheck = opened.attestation.endpoints.before;
  assert.equal(beforeCheck.present, true);
  assert.equal(beforeCheck.digestMatch, false);
  assert.equal(beforeCheck.actualDigest, foreign.digest);
  assert.match(JSON.stringify(opened.attestation.reasons), /另一轮/);
  assert.equal(proofAllowed(opened.attestation), false);
  // 未被调换的收场仍然通过。
  assert.equal(opened.attestation.endpoints.after.digestMatch, true);
});

test('a legacy index-only receipt opens for identity checking as inspection copy', async () => {
  const { take } = await fixtureTake();
  const opened = await openCopy(encodeReceipt(take));
  assert.equal(opened.copy, null);
  assert.equal(opened.attestation.mode, 'inspection');
  assert.equal(opened.attestation.endpoints.before.embedded, false);
  assert.equal(opened.attestation.endpoints.after.embedded, false);
});

test('the head-tail proof is one HTML sheet with exactly two byte-identical originals and time points', async () => {
  const { take } = await fixtureTake();
  const raw = await encodeCopy(take, {
    before: (await pngAsset('estuary')).image,
    after: (await pngAsset('harbor')).image
  });
  const opened = await openCopy(raw);
  const panels = collectHeadTailPanels(opened.take, (owner, shot) =>
    resolveShotSource(shot, opened.copy, new Set()));
  assert.deepEqual(panels.map(panel => panel.key), ['before', 'after']);
  assert.equal(panels[0].zh, '开场');
  assert.equal(panels[1].zh, '收场');
  const ready = await embedPanelOriginals(panels);
  assert.equal(ready[0].dataUrl.startsWith('data:image/png;base64,'), true);
  assert.equal(ready[1].dataUrl.startsWith('data:image/png;base64,'), true);

  const verdict = assessPublication(opened.take);
  const html = formatHeadTailProof({ take: opened.take, verdict, panels: ready, attestation: opened.attestation, generatedAt: 1700000000000 });
  assert.equal((html.match(/data-panel="opening"/g) ?? []).length, 1);
  assert.equal((html.match(/data-panel="closing"/g) ?? []).length, 1);
  assert.equal((html.match(/data:image\/png;base64,/g) ?? []).length, 2);
  assert.match(html, /开场/);
  assert.match(html, /收场/);
  assert.match(html, /时点 12 ms/);
  assert.match(html, /时点 630 ms/);
  assert.match(html, new RegExp(take.id));
  assert.match(html, /核验通过/);
  const embeddedBefore = base64ToBytes(ready[0].dataUrl.split(',')[1]);
  assert.equal(digestOf(embeddedBefore), take.images.before.media.digest);

  const inspectionHtml = formatHeadTailProof({
    take: opened.take,
    verdict,
    panels: ready.map(panel => ({ ...panel, dataUrl: null, problem: '收场原图目前无法打开。' })),
    attestation: await verifyCopy(opened.take, null),
    generatedAt: 1700000000000
  });
  assert.match(inspectionHtml, /副本仅供核查/);
});

test('library persists copy attestation and keeps the take selectable on a fresh workspace', () => {
  const data = {};
  const storage = { getItem: key => (Object.hasOwn(data, key) ? data[key] : null), setItem: (key, value) => { data[key] = value; } };
  return fixtureTake().then(async ({ take, before, after }) => {
    const opened = await openCopy(await encodeCopy(take, { before: before.image, after: after.image }));
    const library = new ReviewLibrary(storage);
    library.add(opened.take, opened.attestation);
    assert.equal(library.copyAttestation(take.id).mode, 'verified');
    const reopened = new ReviewLibrary(storage);
    assert.equal(reopened.active.id, take.id);
    assert.equal(reopened.copyAttestation(take.id).mode, 'verified');
    assert.equal(reopened.select(take.id), true);
  });
});

test('local copy import API stores verified PNGs and rejects digest mismatches', async () => {
  const runtime = await mkdtemp(join(root, '.runtime', 'copy-api-'));
  const { before, after } = await fixtureTake();
  const { origin, close } = await startServer({ site: root, runtime });
  try {
    const headers = { Origin: origin, 'X-Ledger-Capture': 'workbench', 'Content-Type': 'application/json' };
    const ok = await fetch(origin + '/api/copy', {
      method: 'POST', headers,
      body: JSON.stringify({ endpoints: {
        before: { digest: before.digest, data: bytesToBase64(before.image) },
        after: { digest: after.digest, data: bytesToBase64(after.image) }
      } })
    });
    assert.equal(ok.status, 201);
    const saved = await ok.json();
    assert.equal(saved.endpoints.before.url, '/media/' + before.digest + '.png');
    const lookup = await fetch(origin + saved.endpoints.before.url);
    assert.equal(lookup.status, 200);
    assert.deepEqual(Buffer.from(await lookup.arrayBuffer()), before.image);
    assert.match(lookup.headers.get('cache-control'), /immutable/);

    const foreign = await pngAsset('marsh');
    const bad = await fetch(origin + '/api/copy', {
      method: 'POST', headers,
      body: JSON.stringify({ endpoints: { before: { digest: before.digest, data: bytesToBase64(foreign.image) } } })
    });
    assert.equal(bad.status, 400);

    const forbidden = await fetch(origin + '/api/copy', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoints: {} })
    });
    assert.equal(forbidden.status, 403);
  } finally {
    await close();
    await rm(runtime, { recursive: true, force: true });
  }
});

test('tampered copy files used by the browser scenario stay valid JSON fixtures', async () => {
  const { take, before, after } = await fixtureTake();
  const raw = await encodeCopy(take, { before: before.image, after: after.image });
  const dir = await mkdtemp(join(root, '.runtime', 'copy-fixture-'));
  try {
    await writeFile(join(dir, 'happy.json'), raw);
    const missing = JSON.parse(raw);
    delete missing.copy.endpoints.after;
    await writeFile(join(dir, 'missing.json'), JSON.stringify(missing));
    const mixed = JSON.parse(raw);
    mixed.copy.endpoints.before.data = bytesToBase64((await pngAsset('marsh')).image);
    await writeFile(join(dir, 'mixed.json'), JSON.stringify(mixed));
    assert.ok((await readFile(join(dir, 'happy.json'), 'utf8')).includes('"copy"'));
    assert.ok((await readFile(join(dir, 'missing.json'), 'utf8')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
