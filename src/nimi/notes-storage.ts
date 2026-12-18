import type { NimiAppScope } from '@nimiplatform/app-shell';
import type { NimiJsonObject } from '@nimiplatform/sdk/contracts';
import {
  getPassiveNimiScope,
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  onNimiSessionCleared,
} from './runtime.js';
import type { BookmarkSourceKind } from './structure-context.js';

export const NOTES_DOC_FORMAT = 'molstar.nimi-notes/v1';
export const NOTES_STORAGE_PATH = 'molstar/v1/notes.json';
export const GUEST_NOTES_STORAGE_KEY = 'molstar:nimi-guest-notes:v1';

const MAX_NOTES = 120;
const MAX_NOTES_JSON_BYTES = 240 * 1024; // Stay safely under Nimi's 256 KiB single-document JSON limit.

export interface MolecularNoteEntry {
  readonly id: string;
  readonly title: string;
  readonly entryId: string;
  readonly sourceKind: BookmarkSourceKind;
  readonly reloadId: string | null;
  readonly metadataSummary: string;
  readonly markdown: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MolecularNotesDocument {
  readonly format: typeof NOTES_DOC_FORMAT;
  readonly revision: number;
  readonly updatedAt: string;
  readonly items: readonly MolecularNoteEntry[];
}

export interface SaveMolecularNoteInput {
  readonly id?: string;
  readonly title: string;
  readonly entryId: string;
  readonly sourceKind: BookmarkSourceKind;
  readonly reloadId: string | null;
  readonly metadataSummary: string;
  readonly markdown: string;
}

export type ListNotesResult =
  | { readonly status: 'connected'; readonly viewKey: string; readonly items: readonly MolecularNoteEntry[] }
  | { readonly status: 'connection-required'; readonly reason: string };

export type SaveNoteResult =
  | { readonly status: 'saved'; readonly note: MolecularNoteEntry; readonly items: readonly MolecularNoteEntry[] }
  | { readonly status: 'connection-required'; readonly reason: string };

export type DeleteNoteResult =
  | { readonly status: 'deleted'; readonly items: readonly MolecularNoteEntry[] }
  | { readonly status: 'connection-required'; readonly reason: string };

export type ImportGuestNotesResult =
  | { readonly status: 'imported'; readonly importedCount: number; readonly items: readonly MolecularNoteEntry[] }
  | { readonly status: 'empty' }
  | { readonly status: 'connection-required'; readonly reason: string };

type JsonStorageClient = Pick<NimiAppScope['client']['storage'], 'readJson' | 'writeJson' | 'removeJson'>;

interface CachedNotesState {
  readonly viewKey: string;
  readonly revision: number;
  readonly items: readonly MolecularNoteEntry[];
}

let cachedState: CachedNotesState | null = null;
const dismissedGuestImportViewKeys = new Set<string>();

onNimiSessionCleared(() => {
  cachedState = null;
  dismissedGuestImportViewKeys.clear();
});

export function clearNotesCache(): void {
  cachedState = null;
  dismissedGuestImportViewKeys.clear();
}

export function getCachedNimiNotes(): readonly MolecularNoteEntry[] {
  return cachedState?.items ?? [];
}

export function isGuestImportPromptDismissed(viewKey: string | null): boolean {
  return Boolean(viewKey && dismissedGuestImportViewKeys.has(viewKey));
}

export function dismissGuestImportPrompt(viewKey: string | null): void {
  if (viewKey) dismissedGuestImportViewKeys.add(viewKey);
}

function sanitizeSourceKind(value: unknown): BookmarkSourceKind {
  if (value === 'pdb' || value === 'alphafold' || value === 'local') return value;
  return 'local';
}

function sanitizeIdPart(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return cleaned || 'note';
}

function makeNoteId(entryId: string, title: string): string {
  const slug = sanitizeIdPart(entryId || title);
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${slug}-${suffix}`;
}

function parseNoteEntry(raw: unknown): MolecularNoteEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || typeof obj.title !== 'string' || typeof obj.updatedAt !== 'string') {
    return null;
  }
  return {
    id: obj.id,
    title: obj.title,
    entryId: typeof obj.entryId === 'string' ? obj.entryId : '',
    sourceKind: sanitizeSourceKind(obj.sourceKind),
    reloadId: typeof obj.reloadId === 'string' && obj.reloadId.trim() ? obj.reloadId.trim() : null,
    metadataSummary: typeof obj.metadataSummary === 'string' ? obj.metadataSummary : '',
    markdown: typeof obj.markdown === 'string' ? obj.markdown : '',
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : obj.updatedAt,
    updatedAt: obj.updatedAt,
  };
}

function parseNotesDocument(value: unknown): MolecularNotesDocument | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.format !== NOTES_DOC_FORMAT || !Array.isArray(obj.items)) return null;
  const items: MolecularNoteEntry[] = [];
  for (const raw of obj.items) {
    const parsed = parseNoteEntry(raw);
    if (parsed) items.push(parsed);
  }
  return {
    format: NOTES_DOC_FORMAT,
    revision: typeof obj.revision === 'number' && Number.isFinite(obj.revision) ? obj.revision : 0,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
    items: items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  };
}

function serializeNotesDocument(doc: MolecularNotesDocument): NimiJsonObject {
  return {
    format: doc.format,
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    items: doc.items.map((item) => ({
      id: item.id,
      title: item.title,
      entryId: item.entryId,
      sourceKind: item.sourceKind,
      reloadId: item.reloadId,
      metadataSummary: item.metadataSummary,
      markdown: item.markdown,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })),
  };
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; reasonCode?: unknown; status?: unknown; message?: unknown };
  const code = typeof record.code === 'string' ? record.code : '';
  const reasonCode = typeof record.reasonCode === 'string' ? record.reasonCode : '';
  const message = typeof record.message === 'string' ? record.message : '';
  const combined = `${code} ${reasonCode} ${message}`.toLowerCase();
  return (
    record.status === 404 ||
    combined.includes('not-found') ||
    combined.includes('not_found') ||
    combined.includes('not found') ||
    combined.includes('enoent') ||
    combined.includes('missing')
  );
}

async function readNotesDoc(storage: JsonStorageClient): Promise<MolecularNotesDocument | null> {
  try {
    const doc = await storage.readJson(NOTES_STORAGE_PATH);
    if (!doc || doc.value === null || doc.value === undefined) return null;
    return parseNotesDocument(doc.value);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

function normalizeNoteInput(input: SaveMolecularNoteInput, existing?: MolecularNoteEntry): MolecularNoteEntry {
  const entryId = input.entryId.trim() || 'Untitled';
  const title = input.title.trim() || `${entryId} Study Note`;
  const markdown = input.markdown.replace(/\r\n/g, '\n').trim();
  const reloadId = input.reloadId?.trim() ? input.reloadId.trim().toUpperCase() : null;
  const now = new Date().toISOString();

  if (!markdown && !reloadId) {
    throw new Error('Add study notes or load a PDB/AlphaFold structure before saving.');
  }

  return {
    id: existing?.id ?? input.id ?? makeNoteId(entryId, title),
    title,
    entryId,
    sourceKind: input.sourceKind,
    reloadId,
    metadataSummary: input.metadataSummary.trim().slice(0, 600),
    markdown,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

/**
 * Guest-mode browser-local notes & bookmarks (`localStorage`).
 * Strictly isolated from authenticated Nimi PC storage; NEVER auto-merged on sign-in.
 */
export function readGuestNotes(): MolecularNoteEntry[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(GUEST_NOTES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const items: MolecularNoteEntry[] = [];
    for (const entry of parsed) {
      const valid = parseNoteEntry(entry);
      if (valid) items.push(valid);
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    return [];
  }
}

export function saveGuestNote(input: SaveMolecularNoteInput): {
  readonly note: MolecularNoteEntry;
  readonly items: readonly MolecularNoteEntry[];
} {
  const current = readGuestNotes();
  const existing = input.id ? current.find((item) => item.id === input.id) : undefined;
  const note = normalizeNoteInput(input, existing);
  const nextItems = [note, ...current.filter((item) => item.id !== note.id)].slice(0, MAX_NOTES);
  try {
    localStorage.setItem(GUEST_NOTES_STORAGE_KEY, JSON.stringify(nextItems));
  } catch {
    throw new Error('Unable to save guest note to browser localStorage.');
  }
  return { note, items: nextItems };
}

export function deleteGuestNote(id: string): MolecularNoteEntry[] {
  const nextItems = readGuestNotes().filter((item) => item.id !== id);
  try {
    if (nextItems.length === 0) {
      localStorage.removeItem(GUEST_NOTES_STORAGE_KEY);
    } else {
      localStorage.setItem(GUEST_NOTES_STORAGE_KEY, JSON.stringify(nextItems));
    }
  } catch {
    // Ignore storage cleanup errors.
  }
  return nextItems;
}

export function clearGuestNotes(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(GUEST_NOTES_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Passive listing: reads saved Nimi PC notes ONLY when already passively connected.
 * Never prompts for sign-in or opens Nimi Center.
 */
export async function listNimiNotesPassive(): Promise<{
  readonly connected: boolean;
  readonly viewKey: string | null;
  readonly items: readonly MolecularNoteEntry[];
}> {
  const scope = getPassiveNimiScope();
  if (!scope) {
    cachedState = null;
    return { connected: false, viewKey: null, items: [] };
  }

  const doc = await readNotesDoc(scope.client.storage);
  const items = doc?.items ?? [];
  cachedState = {
    viewKey: scope.viewKey,
    revision: doc?.revision ?? 0,
    items,
  };
  return { connected: true, viewKey: scope.viewKey, items };
}

/** Explicit user-initiated connect & refresh for Nimi PC Molecular Notes & Bookmarks. */
export async function connectAndListNimiNotes(): Promise<ListNotesResult> {
  const guard = await guardNimiRuntime({
    feature: 'Nimi PC Molecular Notes & Bookmarks',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: 'connection-required', reason: guard.reason };
    }
    throw new Error('Nimi PC Molecular Notes unavailable.');
  }

  const scope = guard.scope;
  if (scope.signal.aborted) {
    return { status: 'connection-required', reason: 'disconnected' };
  }

  const doc = await readNotesDoc(scope.client.storage);
  const items = doc?.items ?? [];
  cachedState = {
    viewKey: scope.viewKey,
    revision: doc?.revision ?? 0,
    items,
  };
  return { status: 'connected', viewKey: scope.viewKey, items };
}

async function writeVerifiedNotesDoc(
  scope: NimiAppScope,
  items: readonly MolecularNoteEntry[],
  previousRevision: number,
): Promise<readonly MolecularNoteEntry[]> {
  const sorted = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_NOTES);
  const nextDoc: MolecularNotesDocument = {
    format: NOTES_DOC_FORMAT,
    revision: previousRevision + 1,
    updatedAt: new Date().toISOString(),
    items: sorted,
  };

  const payload = serializeNotesDocument(nextDoc);
  const byteLength = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
  if (byteLength > MAX_NOTES_JSON_BYTES) {
    throw new Error(
      'Saved molecular notes exceed the 256 KiB JSON document limit. Export or delete older notes before saving more.',
    );
  }

  const written = await scope.client.storage.writeJson(NOTES_STORAGE_PATH, payload);
  if (scope.signal.aborted || !written || written.sizeBytes <= 0) {
    throw new Error('Nimi PC storage did not confirm writing molstar/v1/notes.json.');
  }

  cachedState = {
    viewKey: scope.viewKey,
    revision: nextDoc.revision,
    items: sorted,
  };
  return sorted;
}

export async function saveNoteToNimiPc(input: SaveMolecularNoteInput): Promise<SaveNoteResult> {
  // Validate input before invoking Runtime guard so empty saves fail fast locally.
  normalizeNoteInput(input);

  const guard = await guardNimiRuntime({
    feature: 'Save Molecular Note to Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: 'connection-required', reason: guard.reason };
    }
    throw new Error('Unable to save molecular note to Nimi PC.');
  }

  const scope = guard.scope;
  if (scope.signal.aborted) {
    return { status: 'connection-required', reason: 'disconnected' };
  }

  const currentDoc = await readNotesDoc(scope.client.storage);
  const currentItems = currentDoc?.items ?? [];
  const existing = input.id ? currentItems.find((item) => item.id === input.id) : undefined;
  const note = normalizeNoteInput(input, existing);
  const nextItems = [note, ...currentItems.filter((item) => item.id !== note.id)];

  const savedItems = await writeVerifiedNotesDoc(scope, nextItems, currentDoc?.revision ?? 0);
  return { status: 'saved', note, items: savedItems };
}

export async function deleteNoteFromNimiPc(id: string): Promise<DeleteNoteResult> {
  const guard = await guardNimiRuntime({
    feature: 'Delete Molecular Note from Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: 'connection-required', reason: guard.reason };
    }
    throw new Error('Unable to delete molecular note from Nimi PC.');
  }

  const scope = guard.scope;
  if (scope.signal.aborted) {
    return { status: 'connection-required', reason: 'disconnected' };
  }

  const currentDoc = await readNotesDoc(scope.client.storage);
  const currentItems = currentDoc?.items ?? [];
  const nextItems = currentItems.filter((item) => item.id !== id);

  const savedItems = await writeVerifiedNotesDoc(scope, nextItems, currentDoc?.revision ?? 0);
  return { status: 'deleted', items: savedItems };
}

/**
 * Explicit user-initiated import of guest local notes into Nimi PC `molstar/v1/notes.json`.
 * Never called automatically on connect; clears guest `localStorage` ONLY after confirmed write.
 */
export async function importGuestNotesToNimiPc(): Promise<ImportGuestNotesResult> {
  const guestItems = readGuestNotes();
  if (guestItems.length === 0) return { status: 'empty' };

  const guard = await guardNimiRuntime({
    feature: 'Import Guest Notes to Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { status: 'connection-required', reason: guard.reason };
    }
    throw new Error('Unable to import guest notes to Nimi PC.');
  }

  const scope = guard.scope;
  if (scope.signal.aborted) {
    return { status: 'connection-required', reason: 'disconnected' };
  }

  const currentDoc = await readNotesDoc(scope.client.storage);
  const existingItems = currentDoc?.items ?? [];
  const existingIds = new Set(existingItems.map((item) => item.id));
  const merged = [...existingItems];

  for (const guest of guestItems) {
    const id = existingIds.has(guest.id) ? makeNoteId(guest.entryId, guest.title) : guest.id;
    existingIds.add(id);
    merged.push({ ...guest, id });
  }

  const savedItems = await writeVerifiedNotesDoc(scope, merged, currentDoc?.revision ?? 0);
  clearGuestNotes();
  return { status: 'imported', importedCount: guestItems.length, items: savedItems };
}
