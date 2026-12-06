// Pure config-editor state logic (no DOM). Unit-tested with vitest.
import type { EngineEntry } from "./api";
import type { Lang } from "./i18n";

export const ENGINE_TYPES = ["game", "research", "mate"] as const;

const ULID_ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function generateId(randomBytes?: (n: number) => number[]): string {
  let time = Date.now();
  let out = "";
  for (let i = 0; i < 10; i++) {
    const mod = time % 32;
    out = ULID_ENCODING.charAt(mod) + out;
    time = (time - mod) / 32;
  }
  const rand = randomBytes ? randomBytes(16) : Array.from(crypto.getRandomValues(new Uint8Array(16)));
  for (let i = 0; i < 16; i++) out += ULID_ENCODING.charAt(rand[i] % 32);
  return out;
}

/** Normalize legacy `type` forms to a sorted, deduplicated list. */
export function normalizeType(input: unknown): string[] {
  const list = Array.isArray(input) ? input : input === "both" || input === undefined ? ["game", "research", "mate"] : [input];
  const filtered = [...new Set(list.filter((t): t is string => typeof t === "string" && (ENGINE_TYPES as readonly string[]).includes(t)))];
  filtered.sort();
  return filtered;
}

export interface Group {
  id: string;
  name: string;
}

export function uniqueGroups(engines: EngineEntry[], virtual: Group[]): Group[] {
  const groups = new Map<string, string>();
  for (const eng of engines) {
    if (eng.analysisDBGroupId && eng.analysisDBGroupName) groups.set(eng.analysisDBGroupId, eng.analysisDBGroupName);
  }
  for (const g of virtual) groups.set(g.id, g.name);
  return [...groups.entries()].map(([id, name]) => ({ id, name }));
}

export function renameGroup(engines: EngineEntry[], virtual: Group[], groupId: string, name: string): void {
  for (const eng of engines) if (eng.analysisDBGroupId === groupId) eng.analysisDBGroupName = name;
  for (const g of virtual) if (g.id === groupId) g.name = name;
}

/**
 * Normalize a group name typed into the in-app modal. Returns the trimmed
 * name, or null when the input is empty/cancelled. The editor must use an
 * in-app form instead of `window.prompt`: Wry's macOS WKUIDelegate does not
 * implement the text-input panel, so `prompt()` always resolves to null
 * there and group create/rename silently no-ops.
 */
export function normalizeGroupName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  return name ? name : null;
}

/**
 * True while a keydown belongs to an ongoing IME composition (e.g. Japanese
 * kana-kanji conversion). `keyCode 229` is the composition marker WebKit
 * reports; `isComposing` is the spec-compliant flag. Callers must ignore
 * Enter/Escape while this holds, otherwise confirming a conversion would
 * submit the dialog and cancelling one would close it.
 */
export function isImeComposingKey(e: { isComposing?: boolean; keyCode?: number }): boolean {
  return e.isComposing === true || e.keyCode === 229;
}

export function deleteGroup(engines: EngineEntry[], virtual: Group[], groupId: string): Group[] {
  for (const eng of engines) {
    if (eng.analysisDBGroupId === groupId) {
      delete eng.analysisDBGroupId;
      delete eng.analysisDBGroupName;
    }
  }
  return virtual.filter((g) => g.id !== groupId);
}

export function addGroup(engines: EngineEntry[], virtual: Group[], name: string, idGen: () => string): { id: string; created: boolean } {
  const existing = uniqueGroups(engines, virtual).find((g) => g.name === name);
  if (existing) return { id: existing.id, created: false };
  const id = idGen();
  virtual.push({ id, name });
  return { id, created: true };
}

/** Move one entry to its final index, preserving the order of the other entries. */
export function moveEngine(engines: EngineEntry[], from: number, to: number): void {
  if (!Number.isInteger(from) || !Number.isInteger(to)) return;
  if (from === to || from < 0 || from >= engines.length || to < 0 || to >= engines.length) return;
  const [engine] = engines.splice(from, 1);
  engines.splice(to, 0, engine);
}

export function duplicateEngine(engines: EngineEntry[], index: number, idGen: () => string): void {
  const source = engines[index];
  if (!source) return;
  const copy: EngineEntry = JSON.parse(JSON.stringify(source));
  copy.name = `${copy.name} (Copy)`;
  copy.id = idGen();
  engines.splice(index + 1, 0, copy);
}

// Confirm-gated engine removal. The confirmation is awaited before touching
// `engines`: dropping the `await` at the call site (or a dialog that never
// settles) must leave the list unchanged. Dialog failures fail closed.
export async function deleteEngineIfConfirmed(
  engines: EngineEntry[],
  index: number,
  confirm: () => Promise<boolean>,
): Promise<boolean> {
  let ok = false;
  try {
    ok = await confirm();
  } catch {
    return false;
  }
  if (!ok) return false;
  if (index < 0 || index >= engines.length) return false;
  engines.splice(index, 1);
  return true;
}

export type OptionRowType = "string" | "boolean" | "spin" | "combo";

export interface OptionRow {
  key: string;
  value: string | number | boolean;
  type: OptionRowType;
  min?: number;
  max?: number;
}

// engines.json v2: resource budget settings.
export interface ResourceGroup {
  id: string;
  name: string;
  budget: number;
}

export interface ResourceSettings {
  enabled: boolean;
  groups: ResourceGroup[];
}

export interface EngineResourceSetting {
  groupId: string;
  autoThreads: boolean;
  cost?: number;
}

export const MIN_RESOURCE_BUDGET = 1;
export const MAX_RESOURCE_BUDGET = 100_000;

export function isResourceSettings(value: unknown): value is ResourceSettings {
  return (
    isObject(value) &&
    typeof value.enabled === "boolean" &&
    Array.isArray(value.groups) &&
    value.groups.every(isResourceGroup)
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isResourceGroup(value: unknown): value is ResourceGroup {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.name === "string" &&
    typeof value.budget === "number" &&
    Number.isInteger(value.budget) &&
    value.budget >= MIN_RESOURCE_BUDGET &&
    value.budget <= MAX_RESOURCE_BUDGET
  );
}

/** Sanitize an engines.json `resources` value into editor state. */
export function normalizeResourceSettings(value: unknown): ResourceSettings {
  if (!isResourceSettings(value)) return { enabled: false, groups: [] };
  return { enabled: value.enabled, groups: value.groups.map((group) => ({ ...group })) };
}

/** Default local CPU group, proposed from the editor machine's core count. */
export function defaultResourceGroup(cores: number, lang: Lang): ResourceGroup {
  return {
    id: "local-cpu",
    name: lang === "ja" ? "ローカル CPU" : "Local CPU",
    budget: clampResourceBudget(cores),
  };
}

/**
 * Prepare the default local CPU group when the registry has no group yet,
 * so a first-time user can assign engines without creating one by hand.
 * Deleting the seeded group is not undone until the next load.
 */
export function withDefaultResourceGroup(
  settings: ResourceSettings,
  cores: number,
  lang: Lang,
): ResourceSettings {
  if (settings.groups.length > 0) return settings;
  return { enabled: settings.enabled, groups: [defaultResourceGroup(cores, lang)] };
}

function clampResourceBudget(value: number): number {
  if (!Number.isFinite(value)) return MIN_RESOURCE_BUDGET;
  return Math.min(MAX_RESOURCE_BUDGET, Math.max(MIN_RESOURCE_BUDGET, Math.round(value)));
}

export interface EngineResourcePatch {
  groupId: string;
  autoThreads: boolean;
  cost: number;
}

/**
 * Build the engine's `resource` field from the modal. Manual mode requires
 * a valid cost; an invalid one is reported through `errors` and left unset.
 */
export function collectEngineResource(
  patch: EngineResourcePatch,
  errors: string[],
): EngineResourceSetting | undefined {
  if (!patch.groupId) return undefined;
  if (patch.autoThreads) return { groupId: patch.groupId, autoThreads: true };
  const cost = Number(patch.cost);
  if (!Number.isInteger(cost) || cost < MIN_RESOURCE_BUDGET || cost > MAX_RESOURCE_BUDGET) {
    errors.push(String(patch.cost));
    return undefined;
  }
  return { groupId: patch.groupId, autoThreads: false, cost };
}

/** Validate one editable budget input; returns the clamped value or undefined. */
export function validateResourceBudget(raw: string): number | undefined {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_RESOURCE_BUDGET || value > MAX_RESOURCE_BUDGET) {
    return undefined;
  }
  return value;
}


/** Collect option rows into an engines.json `options` object, validating ranges. */
export function collectOptions(rows: OptionRow[]): { options: Record<string, string | number | boolean>; errors: string[] } {
  const options: Record<string, string | number | boolean> = {};
  const errors: string[] = [];
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    if (row.type === "boolean") {
      options[key] = row.value === true || String(row.value) === "true";
    } else if (row.type === "spin") {
      const num = Number(row.value);
      if (row.min !== undefined && row.max !== undefined && (num < row.min || num > row.max)) {
        errors.push(`${key}: ${row.min} から ${row.max} の範囲で入力してください。`);
      }
      options[key] = num;
    } else {
      options[key] = String(row.value);
    }
  }
  return { options, errors };
}

export interface EngineEditPatch {
  id: string;
  name: string;
  type: string[];
  path: string;
  options: Record<string, string | number | boolean>;
  saveAnalysisDB: boolean;
  groupId: string;
  groupName: string;
  resource?: EngineResourceSetting;
}

/**
 * Apply a modal edit onto an engine entry, preserving unknown fields.
 * The backend `normalize_engine_entry` keeps unknown keys on round-trip;
 * the UI must do the same so editing a name does not drop extra metadata.
 * DB-related keys are removed explicitly when unset (not by rebuilding).
 */
export function applyEngineEdit(original: EngineEntry | undefined, patch: EngineEditPatch): EngineEntry {
  const entry: EngineEntry = original ? { ...original } : { id: "", name: "", path: "" };
  entry.id = patch.id;
  entry.name = patch.name;
  entry.type = patch.type;
  entry.path = patch.path;
  entry.options = patch.options;
  if (patch.resource) {
    entry.resource = patch.resource;
  } else {
    delete entry.resource;
  }
  if (patch.saveAnalysisDB) {
    delete entry.skipAnalysisDB;
  } else {
    entry.skipAnalysisDB = true;
  }
  if (patch.groupId) {
    entry.analysisDBGroupId = patch.groupId;
    if (patch.groupName) {
      entry.analysisDBGroupName = patch.groupName;
    } else {
      delete entry.analysisDBGroupName;
    }
  } else {
    delete entry.analysisDBGroupId;
    delete entry.analysisDBGroupName;
  }
  return entry;
}

/** Read one engine's saved resource assignment for the modal, with defaults. */
export function readEngineResource(entry: EngineEntry | undefined): EngineResourcePatch {
  const resource = entry?.resource;
  const threadsLinkedCost = readThreadsLinkedCost(entry);
  const autoThreads = resource?.autoThreads ?? threadsLinkedCost !== undefined;
  return {
    groupId: resource?.groupId ?? "",
    autoThreads,
    cost: resource?.autoThreads === false ? (resource?.cost ?? 1) : (threadsLinkedCost ?? 1),
  };
}

/**
 * Effective cost shown in the engine list and used for budget warnings.
 * Undefined while the engine is unmanaged or its cost cannot be resolved.
 */
export function engineDisplayCost(entry: EngineEntry): number | undefined {
  const resource = entry.resource;
  if (!resource?.groupId) return undefined;
  if (resource.autoThreads === false) {
    const cost = resource.cost;
    return validateResourceBudget(cost === undefined ? "" : String(cost));
  }
  return readThreadsLinkedCost(entry);
}

/** Suggested name for a newly added resource group. */
export function defaultResourceGroupName(index: number, lang: Lang): string {
  return lang === "ja" ? `グループ ${index}` : `Group ${index}`;
}

/**
 * Confirm-gated resource group removal. Deleting a group also unassigns its
 * engines, so the confirmation must settle before either side changes; a
 * dialog failure fails closed.
 */
export async function deleteResourceGroupIfConfirmed(
  resources: ResourceSettings,
  engines: EngineEntry[],
  groupId: string,
  confirm: () => Promise<boolean>,
): Promise<boolean> {
  let ok = false;
  try {
    ok = await confirm();
  } catch {
    return false;
  }
  if (!ok) return false;
  const index = resources.groups.findIndex((group) => group.id === groupId);
  if (index < 0) return false;
  for (const eng of engines) {
    if (eng.resource?.groupId === groupId) delete eng.resource;
  }
  resources.groups.splice(index, 1);
  return true;
}

/** Threads value linked to the engine's own option, when present. */
export function readThreadsLinkedCost(entry: Pick<EngineEntry, "options"> | undefined): number | undefined {
  const value = entry?.options?.["Threads"];
  return typeof value === "number" ? validateResourceBudget(String(value)) : undefined;
}

/** Rough logical core count of the machine running the editor. */
export function editorCoreCountFallback(): number {
  const hardware = typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined;
  return hardware && hardware >= 1 ? hardware : 1;
}

/**
 * Probe generation counter. Each modal session (open/close/switch) starts a
 * new generation so a late probe result from a previous form can never
 * populate the current one. The backend still merges options; this only
 * decides whether a result belongs to the visible session.
 */
export class ProbeSession {
  private seq = 0;

  /**
   * Begin a new generation. Callers that only close a session (modal
   * close, page unload) discard the id; the increment alone invalidates
   * every in-flight probe.
   */
  next(): number {
    this.seq += 1;
    return this.seq;
  }

  /** True when `id` was issued by the latest `next()` call. */
  isCurrent(id: number): boolean {
    return id === this.seq;
  }
}

/** Engine-registry validation shared by the editor save path (backend revalidates). */
export function validateRegistry(engines: EngineEntry[], editingIndex: number, candidate: EngineEntry): string | null {
  if (!candidate.name.trim() || !candidate.id.trim() || !candidate.path.trim()) return "required";
  if (candidate.type !== undefined && candidate.type.length === 0) return "typeRequired";
  if (editingIndex < 0 && engines.some((e) => e.id === candidate.id)) return "duplicateId";
  return null;
}
