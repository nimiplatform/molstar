import { OrderedSet } from '@molstar/core/data/int';
import { StructureElement } from '@molstar/model/model/structure';
import { PluginContext } from '@molstar/plugin/context';
import { DefaultPluginSpec } from '@molstar/plugin/default-spec';
import { createViewerRegistry } from '@molstar/viewer/registry';
import type { NimiAppScope, NimiRequireRuntimeResult, NimiShellElement } from '@nimiplatform/app-shell';
import type { NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app';
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearGuestNotes,
  clearNotesCache,
  connectAndListNimiNotes,
  deleteNoteFromNimiPc,
  getCachedNimiNotes,
  listNimiNotesPassive,
  NOTES_STORAGE_PATH,
  readGuestNotes,
  saveGuestNote,
  saveNoteToNimiPc,
} from '../notes-storage.js';
import {
  attachNimiShell,
  getNimiSessionState,
  initNimiLifecycle,
  isNimiSlotReady,
  isScientistSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  onNimiSessionCleared,
  resetNimiLifecycleForTests,
  SCIENTIST_SLOT_ID,
  setRequireRuntimeOverride,
  shouldClearOnScopeLoss,
} from '../runtime.js';
import { formatTutorMarkdownExport, streamScientistTurn } from '../scientist-client.js';
import {
  extractLiveStructureContext,
  inferSourceReloadInfo,
  type MolstarStructureContext,
  serializeStructureContextForPrompt,
} from '../structure-context.js';

class MemoryStorage {
  private readonly store = new Map<string, string>();
  get length(): number {
    return this.store.size;
  }
  clear(): void {
    this.store.clear();
  }
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

function makeFakeJsonStorage() {
  const docs = new Map<string, NimiJsonValue>();
  return {
    docs,
    readJson: vi.fn(async (relativePath: string) => {
      if (!docs.has(relativePath)) {
        const err = new Error(`Not found: ${relativePath}`) as Error & { status?: number; code?: string };
        err.status = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const value = structuredClone(docs.get(relativePath)!);
      const sizeBytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
      return { value, sizeBytes };
    }),
    writeJson: vi.fn(async (relativePath: string, value: NimiJsonValue) => {
      const cloned = structuredClone(value);
      docs.set(relativePath, cloned);
      const sizeBytes = new TextEncoder().encode(JSON.stringify(cloned)).byteLength;
      return { value: cloned, sizeBytes };
    }),
    removeJson: vi.fn(async (relativePath: string) => {
      const removed = docs.delete(relativePath);
      return { removed };
    }),
  };
}

function makeFakeShell(
  initialScope: NimiAppScope | null = null,
  initialSlot: { modelName: string; source: string; posture: string; ready?: boolean } | null = {
    modelName: 'test-bio-llm',
    source: 'cloud',
    posture: 'cloud-configured',
    ready: true,
  },
) {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  let currentScope = initialScope;
  let currentSlot = initialSlot;

  const shell = {
    get scope() {
      return currentScope;
    },
    set scope(next: NimiAppScope | null) {
      currentScope = next;
    },
    setSlot(next: { modelName: string; source: string; posture: string; ready?: boolean } | null) {
      currentSlot = next;
    },
    snapshot: {
      identity: {
        status: initialScope ? 'signed-in' : 'signed-out',
        user: initialScope ? { displayName: 'Rosalind Franklin', handle: 'rosalind' } : null,
      },
      pendingRevocation: false,
    },
    getSlotState: vi.fn((slotId: string) => (slotId === SCIENTIST_SLOT_ID ? currentSlot : null)),
    addEventListener(type: string, listener: (event: Event) => void) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: string, detail: unknown) {
      for (const listener of listeners.get(type) ?? []) {
        listener({ type, detail } as unknown as Event);
      }
    },
  };
  return shell;
}

function makeFakeScope(
  viewKey: string,
  options?: {
    streamTurn?: (input: unknown) => Promise<AsyncIterable<NimiLocalAppTextTurnEvent> & { cancel: () => Promise<void> }>;
    storage?: ReturnType<typeof makeFakeJsonStorage>;
  },
) {
  const controller = new AbortController();
  const storage = options?.storage ?? makeFakeJsonStorage();
  const streamTurn =
    options?.streamTurn ??
    vi.fn(async () => ({
      cancel: vi.fn(async () => undefined),
      async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
        yield {
          type: 'delta',
          text: '## Hemoglobin (4HHB)\n- Contains alpha/beta globin chains and **HEM** porphyrin cofactors.',
          traceId: 'tr-bio-1',
        } as NimiLocalAppTextTurnEvent;
        yield { type: 'completed', finishReason: 'stop', traceId: 'tr-bio-1' } as NimiLocalAppTextTurnEvent;
      },
    }));

  const scope = {
    viewKey,
    signal: controller.signal,
    client: {
      ai: {
        text: {
          streamTurn,
        },
      },
      storage,
    },
  } as unknown as NimiAppScope;

  return { scope, controller, storage, streamTurn };
}

const SAMPLE_PDB_WITH_LIGAND = [
  'HEADER    OXYGEN TRANSPORT                        07-MAR-84   4HHB',
  'TITLE     MINIATURE HEMOGLOBIN ACTIVE SITE FIXTURE',
  'EXPDTA    X-RAY DIFFRACTION',
  'REMARK   2 RESOLUTION.    1.74 ANGSTROMS.',
  'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 10.00           N',
  'ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00 10.00           C',
  'ATOM      3  C   ALA A   1       2.009   1.420   0.000  1.00 10.00           C',
  'ATOM      4  O   ALA A   1       1.251   2.390   0.000  1.00 10.00           O',
  'ATOM      5  N   HIS A   2       3.320   1.550   0.000  1.00 11.00           N',
  'ATOM      6  CA  HIS A   2       3.950   2.860   0.000  1.00 11.00           C',
  'ATOM      7  NE2 HIS A   2       5.200   3.100   0.500  1.00 11.00           N',
  'TER',
  'HETATM    8 FE   HEM A 101       6.900   3.100   0.500  1.00 12.00          FE',
  'HETATM    9  NA  HEM A 101       6.900   5.100   0.500  1.00 12.00           N',
  'HETATM   10  O   HOH A 201       9.000   9.000   9.000  1.00 20.00           O',
  'END',
].join('\n');

const SAMPLE_CONTEXT: MolstarStructureContext = {
  structures: [
    {
      entryId: '4HHB',
      label: '4HHB',
      title: 'The crystal structure of human deoxyhaemoglobin at 1.74 A resolution',
      sourceKind: 'pdb',
      reloadId: '4HHB',
      sourceFormat: 'mmCIF',
      experimentalMethod: 'X-RAY DIFFRACTION',
      resolutionAngstrom: 1.74,
      organism: 'Homo sapiens',
      keywords: 'OXYGEN TRANSPORT',
      hasAlphaFoldPlddt: false,
      atomCount: 4779,
      modelCount: 1,
      polymerChains: [
        {
          chainId: 'A',
          entityId: '1',
          description: 'Hemoglobin subunit alpha',
          subtype: 'polypeptide(L)',
          residueCount: 141,
          sequencePreview: 'VLSPADKTNVKAAWGKVGAHAGEY…',
        },
      ],
      ligands: [
        {
          compId: 'HEM',
          name: 'PROTOPORPHYRIN IX CONTAINING FE',
          formula: 'C34 H32 Fe N4 O4',
          chains: ['A', 'B', 'C', 'D'],
          count: 4,
        },
      ],
      waterCount: 221,
    },
  ],
  selectedResidues: [{ structureLabel: '4HHB', chainId: 'A', compId: 'HIS', seqId: 87, atomCount: 10 }],
  totalSelectedAtoms: 10,
  truncatedSelection: false,
};

beforeEach(() => {
  vi.stubGlobal('localStorage', new MemoryStorage());
  resetNimiLifecycleForTests();
  clearNotesCache();
  clearGuestNotes();
});

afterEach(() => {
  resetNimiLifecycleForTests();
  clearNotesCache();
  clearGuestNotes();
  vi.unstubAllGlobals();
});

describe('Nimi guest-preview passive startup', () => {
  it('never calls requireNimiRuntime during passive startup or passive note listing', async () => {
    const requireSpy = vi.fn<() => Promise<NimiRequireRuntimeResult>>();
    setRequireRuntimeOverride(requireSpy);

    initNimiLifecycle();
    const passive = await listNimiNotesPassive();

    expect(requireSpy).not.toHaveBeenCalled();
    expect(passive).toEqual({ connected: false, viewKey: null, items: [] });
    expect(getNimiSessionState().connected).toBe(false);
  });

  it('evaluates scientist slot readiness via official isNimiSlotReady helper', () => {
    const { scope } = makeFakeScope('acct-slot-1');
    const shell = makeFakeShell(scope, {
      modelName: 'test-bio-llm',
      source: 'cloud',
      posture: 'cloud-configured',
      ready: true,
    });
    attachNimiShell(shell as unknown as NimiShellElement);

    expect(isScientistSlotReady(shell as unknown as NimiShellElement)).toBe(true);
    expect(getNimiSessionState().scientistSlotReady).toBe(true);
    expect(getNimiSessionState().scientistSlot?.ready).toBe(true);

    shell.setSlot({
      modelName: '',
      source: 'unset',
      posture: 'unconfigured',
      ready: false,
    });
    shell.emit('nimi:slot-change', {
      slotId: SCIENTIST_SLOT_ID,
      slot: shell.getSlotState(SCIENTIST_SLOT_ID),
    });

    expect(isScientistSlotReady(shell as unknown as NimiShellElement)).toBe(false);
    expect(getNimiSessionState().scientistSlotReady).toBe(false);
    expect(isNimiSlotReady(null)).toBe(false);
  });
});

describe('Live Mol* structure context extraction', () => {
  it('extracts PDB metadata, polymer chains, non-polymer ligands, water count, and selected residues from a real PluginContext', async () => {
    const plugin = new PluginContext({ ...DefaultPluginSpec(), registry: createViewerRegistry(undefined) });
    await plugin.init();

    try {
      const data = await plugin.builders.data.rawData({ data: SAMPLE_PDB_WITH_LIGAND, label: '4hhb-fixture.pdb' });
      const trajectory = await plugin.builders.structure.parseTrajectory(data, 'pdb');
      const model = await plugin.builders.structure.createModel(trajectory);
      const structureCell = await plugin.builders.structure.createStructure(model);
      const structure = structureCell.obj!.data;

      // Select the first unit's first 4 atoms (ALA 1) to exercise live residue selection extraction.
      const unit = structure.units[0];
      const selectionLoci = StructureElement.Loci(structure, [
        { unit, indices: OrderedSet.ofBounds(0 as any, Math.min(4, unit.elements.length) as any) },
      ]);
      plugin.managers.structure.selection.fromLoci('set', selectionLoci);

      const ctx = extractLiveStructureContext(plugin);
      expect(ctx.structures).toHaveLength(1);
      const summary = ctx.structures[0];
      expect(summary.entryId).toBe('4HHB');
      expect(summary.title).toContain('MINIATURE HEMOGLOBIN ACTIVE SITE FIXTURE');
      expect(summary.experimentalMethod).toBe('X-RAY DIFFRACTION');
      expect(summary.resolutionAngstrom).toBe(1.74);
      expect(summary.sourceKind).toBe('pdb');
      expect(summary.reloadId).toBe('4HHB');
      expect(summary.polymerChains).toHaveLength(1);
      expect(summary.polymerChains[0].chainId).toBe('A');
      expect(summary.polymerChains[0].residueCount).toBe(2);
      expect(summary.ligands.map((l) => l.compId)).toContain('HEM');
      expect(summary.waterCount).toBe(1);
      expect(ctx.selectedResidues.length).toBeGreaterThanOrEqual(1);
      expect(ctx.selectedResidues[0].compId).toBe('ALA');

      const serialized = serializeStructureContextForPrompt(ctx);
      expect(serialized).toContain('4HHB');
      expect(serialized).toContain('Chain A');
      expect(serialized).toContain('HEM');
      expect(serialized).toContain('A:ALA1');
    } finally {
      plugin.dispose();
    }
  });

  it('infers PDB, AlphaFold DB, and local reload sources accurately', () => {
    expect(inferSourceReloadInfo('4hhb', '4HHB', false, 'https://files.rcsb.org/download/4hhb.bcif')).toEqual({
      sourceKind: 'pdb',
      reloadId: '4HHB',
    });
    expect(
      inferSourceReloadInfo(
        'AF-P01308-F1',
        'AF-P01308-F1-model_v4.cif',
        true,
        'https://alphafold.ebi.ac.uk/files/AF-P01308-F1-model_v4.cif',
      ),
    ).toEqual({
      sourceKind: 'alphafold',
      reloadId: 'P01308',
    });
    expect(inferSourceReloadInfo('my-custom-ligand.sdf', 'my-custom-ligand.sdf', false)).toEqual({
      sourceKind: 'local',
      reloadId: null,
    });
  });
});

describe('Nimi AI Structural Tutor (scientist slot)', () => {
  it('returns blocked cleanly without throwing when disconnected', async () => {
    const requireSpy = vi.fn(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
      slotId: SCIENTIST_SLOT_ID,
    }));
    setRequireRuntimeOverride(requireSpy);

    const deltas: string[] = [];
    const result = await streamScientistTurn({
      mode: 'explain',
      context: SAMPLE_CONTEXT,
      onDelta: (d) => deltas.push(d),
    });

    expect(requireSpy).toHaveBeenCalledWith({
      feature: 'AI Structural Tutor (Explain Loaded Structure)',
      action: 'ai',
      slotId: SCIENTIST_SLOT_ID,
    });
    expect(result).toEqual({ ok: false, blocked: true, reason: 'disconnected' });
    expect(deltas).toEqual([]);
  });

  it('streams grounded explanations through scope.client.ai.text.streamTurn with live structure metadata', async () => {
    const { scope, streamTurn } = makeFakeScope('acct-bio-1');
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    const chunks: string[] = [];
    const result = await streamScientistTurn({
      mode: 'ligands',
      context: SAMPLE_CONTEXT,
      onDelta: (delta) => chunks.push(delta),
    });

    expect(streamTurn).toHaveBeenCalledTimes(1);
    const callArg = (streamTurn as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      selection: { slotId: string };
      messages: Array<{ role: string; text: string }>;
    };
    expect(callArg.selection).toEqual({ slotId: SCIENTIST_SLOT_ID });
    expect(callArg.messages[0].role).toBe('system');
    expect(callArg.messages[1].text).toContain('4HHB');
    expect(callArg.messages[1].text).toContain('HEM');
    expect(callArg.messages[1].text).toContain('A:HIS87');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(chunks.join('')).toBe(result.text);
      const md = formatTutorMarkdownExport({
        title: '4HHB Study Notes',
        context: SAMPLE_CONTEXT,
        body: result.text,
      });
      expect(md).toContain('# 4HHB Study Notes');
      expect(md).toContain('PROTOPORPHYRIN IX CONTAINING FE');
    }
  });

  it('cancels an in-flight AI stream cleanly when caller aborts', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const { scope } = makeFakeScope('acct-bio-1', {
      streamTurn: async () => ({
        cancel: cancelSpy,
        async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
          yield { type: 'delta', text: 'Proximal histidine HIS87...', traceId: 'tr-cancel' } as NimiLocalAppTextTurnEvent;
          await secondChunkGate;
          yield { type: 'completed', finishReason: 'stop', traceId: 'tr-cancel' } as NimiLocalAppTextTurnEvent;
        },
      }),
    });
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    const callerAbort = new AbortController();
    const promise = streamScientistTurn({
      mode: 'study-guide',
      context: SAMPLE_CONTEXT,
      signal: callerAbort.signal,
      onDelta: () => {
        callerAbort.abort('user-clicked-stop');
        releaseSecondChunk();
      },
    });

    const result = await promise;
    expect(cancelSpy).toHaveBeenCalled();
    expect(result).toEqual({
      ok: false,
      cancelled: true,
      partialText: 'Proximal histidine HIS87...',
    });
  });

  it('aborts active AI stream immediately on nimi:revoked', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const { scope } = makeFakeScope('acct-bio-1', {
      streamTurn: async () => ({
        cancel: cancelSpy,
        async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
          yield { type: 'delta', text: 'Analyzing catalytic triad...', traceId: 'tr-rev' } as NimiLocalAppTextTurnEvent;
          await gate;
          yield { type: 'completed', finishReason: 'stop', traceId: 'tr-rev' } as NimiLocalAppTextTurnEvent;
        },
      }),
    });

    const shell = makeFakeShell(scope);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    const promise = streamScientistTurn({
      mode: 'mutations',
      context: SAMPLE_CONTEXT,
      onDelta: () => {
        shell.scope = null;
        shell.emit('nimi:revoked', {});
        release();
      },
    });

    const result = await promise;
    unsub();

    expect(cancelSpy).toHaveBeenCalled();
    expect(clearedSpy).toHaveBeenCalledWith('Nimi session revoked');
    expect(result).toEqual({ ok: false, cancelled: true, partialText: 'Analyzing catalytic triad...' });
    expect(getNimiSessionState().connected).toBe(false);
  });
});

describe('Nimi PC Saved Molecular Notes & Guest-Draft Isolation', () => {
  it('saves, lists, updates, and deletes notes & bookmarks at molstar/v1/notes.json', async () => {
    const storage = makeFakeJsonStorage();
    const { scope } = makeFakeScope('acct-a', { storage });
    const shell = makeFakeShell(scope);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    const saved = await saveNoteToNimiPc({
      title: 'Hemoglobin Heme Pocket',
      entryId: '4HHB',
      sourceKind: 'pdb',
      reloadId: '4HHB',
      metadataSummary: 'X-RAY DIFFRACTION · 1.74 Å · Ligands: HEM',
      markdown: '- Proximal His87 coordinates heme iron (Fe2+).',
    });
    expect(saved.status).toBe('saved');
    if (saved.status !== 'saved') return;

    expect(storage.writeJson).toHaveBeenCalledWith(NOTES_STORAGE_PATH, expect.anything());

    const listed = await connectAndListNimiNotes();
    expect(listed.status).toBe('connected');
    if (listed.status === 'connected') {
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0].reloadId).toBe('4HHB');
      expect(listed.items[0].sourceKind).toBe('pdb');
    }

    // Update existing note in-place
    const updated = await saveNoteToNimiPc({
      id: saved.note.id,
      title: 'Hemoglobin Heme Pocket (Updated)',
      entryId: '4HHB',
      sourceKind: 'pdb',
      reloadId: '4HHB',
      metadataSummary: 'X-RAY DIFFRACTION · 1.74 Å · Ligands: HEM',
      markdown: '- Proximal His87 + distal His58 stabilize O2 binding.',
    });
    expect(updated.status).toBe('saved');
    expect(getCachedNimiNotes()).toHaveLength(1);
    expect(getCachedNimiNotes()[0].title).toBe('Hemoglobin Heme Pocket (Updated)');

    const deleted = await deleteNoteFromNimiPc(saved.note.id);
    expect(deleted.status).toBe('deleted');
    expect(getCachedNimiNotes()).toHaveLength(0);
  });

  it('never claims saved when disconnected or when writeJson fails', async () => {
    setRequireRuntimeOverride(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    }));

    const blocked = await saveNoteToNimiPc({
      title: 'Offline Bookmark',
      entryId: '1CRN',
      sourceKind: 'pdb',
      reloadId: '1CRN',
      metadataSummary: 'Crambin',
      markdown: 'Saved while offline test',
    });
    expect(blocked).toEqual({ status: 'connection-required', reason: 'disconnected' });

    const failingStorage = makeFakeJsonStorage();
    failingStorage.writeJson.mockRejectedValueOnce(new Error('Nimi PC offline'));
    const { scope } = makeFakeScope('acct-a', { storage: failingStorage });
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

    await expect(
      saveNoteToNimiPc({
        title: 'Failed Write',
        entryId: '1CRN',
        sourceKind: 'pdb',
        reloadId: '1CRN',
        metadataSummary: 'Crambin',
        markdown: 'Must reject when writeJson fails',
      }),
    ).rejects.toThrow('Nimi PC offline');
  });

  it('handles official isNimiStorageNotFoundError variants as empty notes while rethrowing other errors', async () => {
    const notFoundVariants: Array<Record<string, unknown>> = [
      { code: 'not-found' },
      { reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND' },
      { reasonCode: 'ELECTRON_STANDARD_STORAGE_JSON_NOT_FOUND' },
      { grpcCode: 5 },
    ];

    for (const errShape of notFoundVariants) {
      const storage = makeFakeJsonStorage();
      storage.readJson.mockRejectedValueOnce(Object.assign(new Error('missing doc'), errShape));
      const { scope } = makeFakeScope('acct-nf', { storage });
      setRequireRuntimeOverride(async () => ({ ok: true as const, scope }));

      const listed = await connectAndListNimiNotes();
      expect(listed).toEqual({ status: 'connected', viewKey: 'acct-nf', items: [] });
    }

    const storageErr = makeFakeJsonStorage();
    storageErr.readJson.mockRejectedValueOnce(
      Object.assign(new Error('Permission denied'), { code: 'PERMISSION_DENIED', grpcCode: 7 }),
    );
    const { scope: errScope } = makeFakeScope('acct-nf', { storage: storageErr });
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: errScope }));

    await expect(connectAndListNimiNotes()).rejects.toThrow('Permission denied');
  });

  it('preserves cached notes and local drafts on transient disconnect (retained: true) while cancelling in-flight AI streams, and purges private caches only on explicit sign-out, revocation, or account switch', async () => {
    // 1. User saves a local browser note before connecting Nimi
    saveGuestNote({
      title: 'Local Crambin Note',
      entryId: '1CRN',
      sourceKind: 'pdb',
      reloadId: '1CRN',
      metadataSummary: '0.94 Å',
      markdown: 'Disulfide bridges stabilize crambin.',
    });
    expect(readGuestNotes()).toHaveLength(1);

    // 2. Connect as Account A: local note is NEVER silently written or merged
    const cancelSpy = vi.fn(async () => undefined);
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const storageA = makeFakeJsonStorage();
    const { scope: scopeA } = makeFakeScope('acct-a', {
      storage: storageA,
      streamTurn: async () => ({
        cancel: cancelSpy,
        async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
          yield { type: 'delta', text: 'Inspecting disulfide bonds...', traceId: 'tr-trans' } as NimiLocalAppTextTurnEvent;
          await streamGate;
          yield { type: 'completed', finishReason: 'stop', traceId: 'tr-trans' } as NimiLocalAppTextTurnEvent;
        },
      }),
    });
    const shell = makeFakeShell(scopeA);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

    const passiveInitial = await listNimiNotesPassive();
    expect(passiveInitial.connected).toBe(true);
    expect(passiveInitial.items).toHaveLength(0);
    expect(storageA.writeJson).not.toHaveBeenCalled();

    // User explicitly saves a note to Nimi PC
    const saved = await saveNoteToNimiPc({
      title: 'Account A Active Site Note',
      entryId: '4HHB',
      sourceKind: 'pdb',
      reloadId: '4HHB',
      metadataSummary: '1.74 Å · Ligands: HEM',
      markdown: 'Proximal His87 coordinates heme iron.',
    });
    expect(saved.status).toBe('saved');
    expect(getCachedNimiNotes()).toHaveLength(1);
    expect(readGuestNotes()).toHaveLength(1);

    // 3. Transient disconnect: ONLY aborts in-flight AI stream; preserves cached Nimi PC notes, viewKey, and local notes
    expect(shouldClearOnScopeLoss({ retained: true, reason: 'transient-disconnect' })).toBe(false);
    expect(shouldClearOnScopeLoss({ retained: false, reason: 'signed-out' })).toBe(true);
    expect(shouldClearOnScopeLoss({ retained: false, reason: 'revoked' })).toBe(true);

    const clearedSpy = vi.fn();
    const unsubCleared = onNimiSessionCleared(clearedSpy);

    const streamPromise = streamScientistTurn({
      mode: 'explain',
      context: SAMPLE_CONTEXT,
      onDelta: () => {
        shell.scope = null;
        shell.emit('nimi:scope-change', {
          scope: null,
          viewKey: 'acct-a',
          retained: true,
          reason: 'transient-disconnect',
        });
        releaseStream();
      },
    });

    const streamResult = await streamPromise;
    expect(cancelSpy).toHaveBeenCalled();
    expect(streamResult).toEqual({
      ok: false,
      cancelled: true,
      partialText: 'Inspecting disulfide bonds...',
    });
    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBe('acct-a');
    expect(getCachedNimiNotes()).toHaveLength(1);
    expect(readGuestNotes()).toHaveLength(1);

    // Passive note listing while transiently disconnected must NOT wipe retained cache
    const passiveWhileOffline = await listNimiNotesPassive();
    expect(passiveWhileOffline.connected).toBe(false);
    expect(getCachedNimiNotes()).toHaveLength(1);

    // Reconnecting as the same account preserves retained state cleanly
    const { scope: scopeA2 } = makeFakeScope('acct-a', { storage: storageA });
    shell.scope = scopeA2;
    shell.emit('nimi:scope-change', {
      scope: scopeA2,
      viewKey: 'acct-a',
      retained: true,
      reason: 'connected',
    });
    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getCachedNimiNotes()).toHaveLength(1);

    // 4. Switch account acct-a -> acct-b: Account A private caches purge immediately
    const storageB = makeFakeJsonStorage();
    const { scope: scopeB } = makeFakeScope('acct-b', { storage: storageB });
    shell.scope = scopeB;
    shell.emit('nimi:scope-change', {
      scope: scopeB,
      viewKey: 'acct-b',
      retained: false,
      reason: 'connected',
    });
    expect(clearedSpy).toHaveBeenCalledWith('Nimi account switched');
    expect(getCachedNimiNotes()).toEqual([]);
    expect(readGuestNotes()).toHaveLength(1);

    // Save an Account B note, then explicitly sign out -> clears Account B private cache while keeping local notes
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeB }));
    await saveNoteToNimiPc({
      title: 'Account B Note',
      entryId: '6LU7',
      sourceKind: 'pdb',
      reloadId: '6LU7',
      metadataSummary: 'SARS-CoV-2 Mpro',
      markdown: 'Catalytic dyad His41/Cys145.',
    });
    expect(getCachedNimiNotes()).toHaveLength(1);

    shell.scope = null;
    shell.emit('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'signed-out',
    });
    unsubCleared();

    expect(clearedSpy).toHaveBeenCalledWith('Nimi session signed out');
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getCachedNimiNotes()).toEqual([]);
    expect(readGuestNotes()).toHaveLength(1);
  });
});
