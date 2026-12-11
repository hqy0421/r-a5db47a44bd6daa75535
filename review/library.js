
import { normalizeTake } from '../publish/receipt.js';

const key = 'view-transition-ledger/session-v1';
const capacity = 12;

function readWorkspace(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(key));
    if (!parsed || !Array.isArray(parsed.takes)) {
      return { takes: [], preferences: {}, copies: {} };
    }
    const takes = parsed.takes.slice(0, capacity).flatMap(value => {
      try {
        return [normalizeTake(value)];
      } catch {
        return [];
      }
    });
    const copies = parsed.copies && typeof parsed.copies === 'object' && !Array.isArray(parsed.copies)
      ? parsed.copies
      : {};
    return {
      takes,
      selected: parsed.selected,
      reference: parsed.reference,
      preferences: parsed.preferences && typeof parsed.preferences === 'object' ? parsed.preferences : {},
      copies
    };
  } catch {
    return { takes: [], preferences: {}, copies: {} };
  }
}

export class ReviewLibrary extends EventTarget {
  #storage;
  #workspace;
  #lastSave = true;

  constructor(storage) {
    super();
    this.#storage = storage;
    this.#workspace = readWorkspace(storage);
  }

  get takes() {
    return this.#workspace.takes.slice();
  }

  get preferences() {
    return { ...this.#workspace.preferences };
  }

  get active() {
    return this.takes.find(take => take.id === this.#workspace.selected) ?? this.takes[0] ?? null;
  }

  get reference() {
    return this.takes.find(take => take.id === this.#workspace.reference) ?? null;
  }

  // 外来排练副本的核验结论（verified / inspection），按排练 id 保存；
  // 本机自己录制的排练没有核验记录，闸门对其完全开放。
  copyAttestation(id) {
    return this.#workspace.copies[id] ?? null;
  }

  get copyAttestations() {
    return { ...this.#workspace.copies };
  }

  get lastSave() {
    return this.#lastSave;
  }

  add(take, attestation = null) {
    const collected = normalizeTake(take);
    const distinct = this.#workspace.takes.filter(entry => entry.id !== collected.id);
    this.#workspace.takes = [collected, ...distinct].slice(0, capacity);
    this.#workspace.selected = collected.id;
    if (attestation && typeof attestation === 'object' && attestation.id === collected.id) {
      this.#workspace.copies = { ...this.#workspace.copies, [collected.id]: attestation };
    }
    this.#sync('add');
    return collected;
  }

  select(id) {
    if (!this.takes.some(take => take.id === id)) {
      return false;
    }
    this.#workspace.selected = id;
    this.#sync('select');
    return true;
  }

  toggleReference() {
    const selected = this.active;
    if (!selected) {
      return false;
    }
    this.#workspace.reference = selected.id === this.#workspace.reference ? null : selected.id;
    this.#sync('reference');
    return this.#workspace.reference !== null;
  }

  remember(preferences) {
    this.#workspace.preferences = { ...preferences };
    this.#sync('preferences');
  }

  clear() {
    this.#workspace.takes = [];
    this.#workspace.selected = null;
    this.#workspace.reference = null;
    this.#workspace.copies = {};
    this.#sync('clear');
  }

  #sync(reason) {
    try {
      this.#storage.setItem(key, JSON.stringify(this.#workspace));
      this.#lastSave = true;
    } catch {
      this.#lastSave = false;
    }
    this.dispatchEvent(new CustomEvent('change', { detail: reason }));
  }
}
