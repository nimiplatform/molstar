import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrderedSet } from '@molstar/core/data/int';
import { StructureElement } from '@molstar/model/model/structure';
import { PluginContext } from '@molstar/plugin/context';
import { DefaultPluginSpec } from '@molstar/plugin/default-spec';
import { PluginState } from '@molstar/plugin/state';
import { createViewerRegistry } from '@molstar/viewer/registry';
import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiRequireRuntimeResult,
  NimiShellElement,
} from '@nimiplatform/app-shell';
import type { NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app';
import type { NimiJsonObject, NimiJsonValue } from '@nimiplatform/sdk/contracts';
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
  getPassiveNimiScope,
  initNimiLifecycle,
  isNimiRevocationLocked,
  isNimiSlotReady,
  isScientistSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  onNimiSessionCleared,
  resetNimiLifecycleForTests,
  resolveNimiScopeViewKey,
  resolveStableViewKey,
  SCIENTIST_SLOT_ID,
  setRequireRuntimeOverride,
  shouldClearOnScopeLoss,
} from '../runtime.js';
import {
  BUNDLED_SAMPLE_STRUCTURES,
  findBundledSampleByKey,
  findBundledSampleByReloadId,
} from '../sample-structures.js';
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
      revoked: false,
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

  it('loads bundled offline sample structures into PluginContext with zero network calls and reproducible state snapshots', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('Unexpected external network fetch during offline sample inspection');
    });
    vi.stubGlobal('fetch', fetchSpy);

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const sampleFiles: ReadonlyArray<{
      key: string;
      relPath: string;
      isBinary: boolean;
      expectedEntryId: string;
      expectedSourceKind: 'pdb' | 'alphafold';
      expectedLigand?: string;
      expectAlphaFold?: boolean;
    }> = [
      { key: '1crn', relPath: 'data/examples/1crn.cif', isBinary: false, expectedEntryId: '1CRN', expectedSourceKind: 'pdb' },
      {
        key: '1cbs',
        relPath: 'data/examples/1cbs_full.bcif',
        isBinary: true,
        expectedEntryId: '1CBS',
        expectedSourceKind: 'pdb',
        expectedLigand: 'REA',
      },
      {
        key: 'p04637',
        relPath: 'data/examples/AF-P04637-F1-model_v6.bcif',
        isBinary: true,
        expectedEntryId: 'AF-P04637-F1',
        expectedSourceKind: 'alphafold',
        expectAlphaFold: true,
      },
      {
        key: '1bna',
        relPath: 'data/examples/1bna_confal_pyramids.cif',
        isBinary: false,
        expectedEntryId: '1BNA',
        expectedSourceKind: 'pdb',
      },
    ];

    expect(BUNDLED_SAMPLE_STRUCTURES).toHaveLength(4);
    expect(findBundledSampleByKey('1crn')?.entryId).toBe('1CRN');
    expect(findBundledSampleByReloadId('alphafold', 'P04637')?.key).toBe('p04637');

    for (const sample of sampleFiles) {
      const plugin = new PluginContext({ ...DefaultPluginSpec(), registry: createViewerRegistry(undefined) });
      await plugin.init();
      try {
        const absPath = path.join(repoRoot, sample.relPath);
        const raw = sample.isBinary ? new Uint8Array(fs.readFileSync(absPath)) : fs.readFileSync(absPath, 'utf8');
        const data = await plugin.builders.data.rawData({ data: raw, label: sample.key });
        const trajectory = await plugin.builders.structure.parseTrajectory(data, 'mmcif');
        await plugin.builders.structure.hierarchy.applyPreset(trajectory, 'default');

        const ctx = extractLiveStructureContext(plugin);
        expect(ctx.structures).toHaveLength(1);
        const summary = ctx.structures[0];
        expect(summary.entryId.toUpperCase()).toContain(sample.expectedEntryId.split('-')[0]);
        expect(summary.sourceKind).toBe(sample.expectedSourceKind);
        expect(summary.polymerChains.length).toBeGreaterThanOrEqual(1);
        if (sample.expectedLigand) {
          expect(summary.ligands.map((l) => l.compId)).toContain(sample.expectedLigand);
        }
        if (sample.expectAlphaFold) {
          expect(summary.hasAlphaFoldPlddt).toBe(true);
          expect(summary.reloadId).toBe('P04637');
        }

        // Verify state snapshot capture/validation works cleanly offline for representation/selection reproducibility.
        const snapshot = plugin.state.getSnapshot({
          camera: false,
          canvas3d: false,
          canvas3dContext: false,
          structureSelection: true,
        });
        expect(snapshot.data?.tree?.transforms?.length ?? 0).toBeGreaterThan(1);
        expect(() => PluginState.validateSnapshotTransformers(snapshot)).not.toThrow();
      } finally {
        plugin.dispose();
      }
    }

    expect(fetchSpy).not.toHaveBeenCalled();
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

  it('returns blocked cleanly without throwing when AI slot is unconfigured', async () => {
    const requireSpy = vi.fn(async () => ({
      ok: false as const,
      reason: 'slot-unconfigured' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
      slotId: SCIENTIST_SLOT_ID,
    }));
    setRequireRuntimeOverride(requireSpy);

    const result = await streamScientistTurn({
      mode: 'explain',
      context: SAMPLE_CONTEXT,
      onDelta: () => undefined,
    });

    expect(result).toEqual({ ok: false, blocked: true, reason: 'slot-unconfigured' });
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

  it('clears private caches on session-changed, explicit signed-out state-change, and guards in-flight passive reads across account switch', async () => {
    expect(shouldClearOnScopeLoss({ retained: false, reason: 'session-changed' })).toBe(true);
    expect(shouldClearOnScopeLoss({ reason: 'session-changed' })).toBe(true);
    expect(shouldClearOnScopeLoss({ retained: false, reason: 'manual-disconnect' })).toBe(true);
    expect(shouldClearOnScopeLoss({ retained: true, reason: 'manual-disconnect' })).toBe(false);

    let resolveReadA!: (doc: { value: NimiJsonObject; sizeBytes: number }) => void;
    const slowStorageA = makeFakeJsonStorage();
    slowStorageA.readJson.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReadA = resolve;
        }),
    );

    const { scope: scopeA, controller: controllerA } = makeFakeScope('acct-race-a', { storage: slowStorageA });
    const shell = makeFakeShell(scopeA);
    attachNimiShell(shell as unknown as NimiShellElement);

    const pendingReadA = listNimiNotesPassive();

    // Account switches to acct-race-b while Account A's passive read is still in flight
    controllerA.abort('account-switched');
    const { scope: scopeB } = makeFakeScope('acct-race-b');
    shell.scope = scopeB;
    shell.emit('nimi:scope-change', {
      scope: scopeB,
      viewKey: 'acct-race-b',
      retained: false,
      reason: 'connected',
    });

    resolveReadA({
      value: {
        format: 'molstar.nimi-notes/v1',
        revision: 1,
        updatedAt: '2026-12-20T00:00:00.000Z',
        items: [
          {
            id: 'stale-a',
            title: 'Stale Account A Note',
            entryId: '1CRN',
            sourceKind: 'pdb',
            reloadId: '1CRN',
            metadataSummary: 'Crambin',
            markdown: 'Must never appear under Account B',
            createdAt: '2026-12-20T00:00:00.000Z',
            updatedAt: '2026-12-20T00:00:00.000Z',
          },
        ],
      },
      sizeBytes: 256,
    });

    const staleResult = await pendingReadA;
    expect(staleResult.connected).toBe(false);
    expect(getCachedNimiNotes()).toEqual([]);
    expect(getCachedNimiNotes('acct-race-b')).toEqual([]);

    // Explicit signed-out via nimi:state-change also clears authenticated state cleanly
    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);
    shell.scope = null;
    shell.emit('nimi:state-change', {
      snapshot: {
        webView: null,
        pendingRevocation: false,
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected', reason: 'signed-out' },
        busy: 'none',
        issue: null,
        revoked: false,
        view: null,
      },
    });
    unsub();

    expect(clearedSpy).toHaveBeenCalledWith('Nimi session signed out');
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
  });
});

describe('@nimiplatform/app-shell@0.28.0 multi-namespace viewKey & revocation lifecycle', () => {
  function makeSignedInIdentity(viewKey: string, displayName: string) {
    return {
      status: 'signed-in' as const,
      user: { displayName, handle: displayName.toLowerCase().replace(/\s+/g, '') },
      viewKey,
      signal: new AbortController().signal,
    };
  }

  function makeAppShell027Mock(initialSnapshot?: NimiAppSessionSnapshot) {
    const listeners = new Map<string, Set<(event: Event) => void>>();
    const defaultSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    };
    let currentSnapshot: NimiAppSessionSnapshot = initialSnapshot ?? defaultSnapshot;
    const slot = {
      slotId: SCIENTIST_SLOT_ID,
      capabilityContract: 'text.generate',
      label: 'AI Tutor',
      modelName: 'test-bio-llm',
      source: 'cloud' as const,
      posture: 'cloud-configured',
      ready: true,
    };

    const shell = {
      get snapshot(): NimiAppSessionSnapshot {
        return currentSnapshot;
      },
      set snapshot(next: NimiAppSessionSnapshot) {
        currentSnapshot = next;
      },
      get scope(): NimiAppScope | null {
        return currentSnapshot.runtime.status === 'connected'
          ? currentSnapshot.runtime.scope
          : (currentSnapshot.view?.scope ?? null);
      },
      getSlotState: vi.fn((slotId: string) => (slotId === SCIENTIST_SLOT_ID ? slot : null)),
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

  it('enforces resolveStableViewKey precedence (explicit > matchingWebView > scope.viewKey > null) and never falls back to identity.viewKey', () => {
    const { scope: conn1 } = makeFakeScope('connection-1');
    const { scope: connOther } = makeFakeScope('connection-9');

    const hostedWebShell = makeAppShell027Mock({
      webView: null,
      pendingRevocation: false,
      identity: makeSignedInIdentity('identity-1', 'Ada Lovelace'),
      runtime: { status: 'connected', scope: conn1 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: conn1 },
    });

    // Explicit viewKey wins over view and scope
    expect(resolveStableViewKey(hostedWebShell, conn1, 'explicit-view')).toBe('explicit-view');
    // Matching view.viewKey beats scope.viewKey
    expect(resolveStableViewKey(hostedWebShell, conn1)).toBe('web-1-1');
    // Mismatched scope does NOT inherit another scope's view.viewKey
    expect(resolveStableViewKey(hostedWebShell, connOther)).toBe('connection-9');

    // Desktop uses scope.viewKey, never identity.viewKey
    const desktopShell = makeAppShell027Mock({
      webView: null,
      pendingRevocation: false,
      identity: makeSignedInIdentity('identity-1', 'Ada Lovelace'),
      runtime: { status: 'connected', scope: conn1 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: conn1.viewKey, scope: conn1 },
    });
    expect(resolveStableViewKey(desktopShell, conn1)).toBe('connection-1');

    // Signed-in without view or scope MUST return null (never identity.viewKey)
    const signedInDisconnectedShell = makeAppShell027Mock({
      webView: null,
      pendingRevocation: false,
      identity: makeSignedInIdentity('identity-1', 'Ada Lovelace'),
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    });
    expect(resolveStableViewKey(signedInDisconnectedShell, null)).toBeNull();
  });

  it('keeps Desktop (scope-backed view) connected with ZERO self-wipe on paired nimi:scope-change + same-tick nimi:state-change', () => {
    const shell = makeAppShell027Mock();
    attachNimiShell(shell as unknown as NimiShellElement);

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    const { scope: conn1 } = makeFakeScope('connection-1');
    const desktopConnectedSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: makeSignedInIdentity('identity-1', 'Desktop User'),
      runtime: { status: 'connected', scope: conn1 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: conn1.viewKey, scope: conn1 },
    };

    shell.snapshot = desktopConnectedSnapshot;
    shell.emit('nimi:scope-change', {
      scope: conn1,
      viewKey: 'connection-1',
      retained: false,
      reason: 'connected',
    });
    shell.emit('nimi:state-change', { snapshot: desktopConnectedSnapshot });
    unsub();

    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('connection-1');
    expect(getNimiSessionState().revoked).toBe(false);
    expect(getPassiveNimiScope()).toBe(conn1);
    expect(resolveNimiScopeViewKey(conn1)).toBe('connection-1');
  });

  it('preserves Hosted Web session and retained Nimi notes across connect (web-1-1/connection-1) -> transient-disconnect -> reconnect (connection-2) with ZERO false clears', async () => {
    const storage = makeFakeJsonStorage();
    const { scope: conn1, controller: ctrl1 } = makeFakeScope('connection-1', { storage });
    const identity1 = makeSignedInIdentity('identity-1', 'Rosalind Franklin');

    const initialConnectedSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: identity1,
      runtime: { status: 'connected', scope: conn1 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: conn1 },
    };

    // Attach already-connected Hosted Web shell (exercises syncFromShell view precedence too)
    const shell = makeAppShell027Mock(initialConnectedSnapshot);
    attachNimiShell(shell as unknown as NimiShellElement);

    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(resolveNimiScopeViewKey(conn1)).toBe('web-1-1');

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    // Same-tick nimi:scope-change + nimi:state-change on initial Hosted Web connect -> zero clears
    shell.emit('nimi:scope-change', {
      scope: conn1,
      viewKey: 'web-1-1',
      retained: false,
      reason: 'connected',
    });
    shell.emit('nimi:state-change', { snapshot: initialConnectedSnapshot });
    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');

    // Save a note under Hosted Web connection-1 -> cachedState.viewKey MUST be canonical 'web-1-1'
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: conn1 }));
    const saved = await saveNoteToNimiPc({
      title: 'Hosted Web Heme Note',
      entryId: '4HHB',
      sourceKind: 'pdb',
      reloadId: '4HHB',
      metadataSummary: '1.74 Å · Ligands: HEM',
      markdown: 'Retained across transient reconnect.',
    });
    expect(saved.status).toBe('saved');
    expect(getCachedNimiNotes('web-1-1')).toHaveLength(1);
    expect(getCachedNimiNotes('connection-1')).toEqual([]);

    const passiveBefore = await listNimiNotesPassive();
    expect(passiveBefore.connected).toBe(true);
    expect(passiveBefore.viewKey).toBe('web-1-1');
    expect(passiveBefore.items).toHaveLength(1);

    // Retained transient disconnect: view stays 'web-1-1', scope becomes null
    ctrl1.abort('transient-disconnect');
    const recoveringSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: identity1,
      runtime: { status: 'recovering' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: null },
    };
    shell.snapshot = recoveringSnapshot;
    shell.emit('nimi:disconnected', { manual: false, retained: true });
    shell.emit('nimi:scope-change', {
      scope: null,
      viewKey: 'web-1-1',
      retained: true,
      reason: 'transient-disconnect',
    });
    shell.emit('nimi:state-change', { snapshot: recoveringSnapshot });

    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getCachedNimiNotes('web-1-1')).toHaveLength(1);

    // Reconnect under same view 'web-1-1' with new runtime scope 'connection-2'
    const { scope: conn2 } = makeFakeScope('connection-2', { storage });
    const reconnectedSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: identity1,
      runtime: { status: 'connected', scope: conn2 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: conn2 },
    };
    shell.snapshot = reconnectedSnapshot;
    shell.emit('nimi:scope-change', {
      scope: conn2,
      viewKey: 'web-1-1',
      retained: true,
      reason: 'connected',
    });
    shell.emit('nimi:state-change', { snapshot: reconnectedSnapshot });
    unsub();

    expect(clearedSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getPassiveNimiScope()).toBe(conn2);
    expect(resolveNimiScopeViewKey(conn2)).toBe('web-1-1');
    expect(getCachedNimiNotes('web-1-1')).toHaveLength(1);

    const passiveAfter = await listNimiNotesPassive();
    expect(passiveAfter.connected).toBe(true);
    expect(passiveAfter.viewKey).toBe('web-1-1');
    expect(passiveAfter.items).toHaveLength(1);
  });

  it('clears private state exactly ONCE on cross-account switch (web-1-1 / identity-1 -> web-2-1 / identity-2)', async () => {
    const storage1 = makeFakeJsonStorage();
    const { scope: conn1, controller: ctrl1 } = makeFakeScope('connection-1', { storage: storage1 });
    const snapshot1: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: makeSignedInIdentity('identity-1', 'Account One'),
      runtime: { status: 'connected', scope: conn1 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: conn1 },
    };

    const shell = makeAppShell027Mock(snapshot1);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: conn1 }));

    await saveNoteToNimiPc({
      title: 'Account One Secret Note',
      entryId: '1CRN',
      sourceKind: 'pdb',
      reloadId: '1CRN',
      metadataSummary: 'Crambin',
      markdown: 'Private to Account One.',
    });
    expect(getCachedNimiNotes('web-1-1')).toHaveLength(1);

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    // Switch to Account 2 with paired nimi:scope-change + same-tick nimi:state-change
    ctrl1.abort('account-switch');
    const storage2 = makeFakeJsonStorage();
    const { scope: conn2 } = makeFakeScope('connection-2', { storage: storage2 });
    const snapshot2: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: makeSignedInIdentity('identity-2', 'Account Two'),
      runtime: { status: 'connected', scope: conn2 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-2-1', scope: conn2 },
    };

    shell.snapshot = snapshot2;
    shell.emit('nimi:scope-change', {
      scope: conn2,
      viewKey: 'web-2-1',
      retained: false,
      reason: 'connected',
    });
    shell.emit('nimi:state-change', { snapshot: snapshot2 });
    unsub();

    expect(clearedSpy).toHaveBeenCalledTimes(1);
    expect(clearedSpy).toHaveBeenCalledWith('Nimi account switched');
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-2-1');
    expect(getPassiveNimiScope()).toBe(conn2);
    expect(getCachedNimiNotes('web-1-1')).toEqual([]);
    expect(getCachedNimiNotes('web-2-1')).toEqual([]);
  });

  it('latches revocation, deduplicates notifyCleared across nimi:revoked + nimi:scope-change + nimi:state-change (revoked & reasonCode), and unlocks on nimi:state-change-only explicit signed-out after revoked or manual-disconnect', async () => {
    const storage = makeFakeJsonStorage();
    const { scope: conn1, controller: ctrl1 } = makeFakeScope('connection-1', { storage });
    const identity1 = makeSignedInIdentity('identity-1', 'Rosalind Franklin');

    const connectedSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: identity1,
      runtime: { status: 'connected', scope: conn1 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: conn1 },
    };

    const shell = makeAppShell027Mock(connectedSnapshot);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: conn1 }));

    await saveNoteToNimiPc({
      title: 'Revocation Test Note',
      entryId: '4HHB',
      sourceKind: 'pdb',
      reloadId: '4HHB',
      metadataSummary: '1.74 Å',
      markdown: 'Must purge once on revocation.',
    });
    expect(getCachedNimiNotes('web-1-1')).toHaveLength(1);

    const clearedSpy = vi.fn();
    const unsub = onNimiSessionCleared(clearedSpy);

    // 1. Revocation tick: nimi:revoked + same-tick nimi:scope-change (revoked) + same-tick nimi:state-change (revoked: true)
    ctrl1.abort('revoked');
    const pendingRevocationSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: true,
      view: null,
    };
    shell.snapshot = pendingRevocationSnapshot;
    shell.emit('nimi:revoked', { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' });
    shell.emit('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'revoked',
    });
    shell.emit('nimi:state-change', { snapshot: pendingRevocationSnapshot });

    expect(clearedSpy).toHaveBeenCalledTimes(1);
    expect(clearedSpy).toHaveBeenCalledWith('Nimi session revoked');
    expect(isNimiRevocationLocked()).toBe(true);
    expect(getNimiSessionState().revoked).toBe(true);
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getPassiveNimiScope()).toBeNull();
    expect(getCachedNimiNotes()).toEqual([]);

    // A follow-up revocation reasonCode tick with identity still 'signed-in' MUST stay locked and NOT re-notify or unlock
    const pausedSourceSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: identity1,
      runtime: { status: 'unavailable' },
      busy: 'none',
      issue: {
        area: 'runtime',
        message: 'App source paused in Nimi Home.',
        reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED',
      },
      revoked: true,
      view: null,
    };
    shell.snapshot = pausedSourceSnapshot;
    shell.emit('nimi:state-change', { snapshot: pausedSourceSnapshot });

    expect(clearedSpy).toHaveBeenCalledTimes(1);
    expect(isNimiRevocationLocked()).toBe(true);
    expect(getNimiSessionState().revoked).toBe(true);

    // Explicit signed-out tick while revoked is STILL true MUST remain locked
    const signOutStillPendingRevocation: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: true,
      view: null,
    };
    shell.snapshot = signOutStillPendingRevocation;
    shell.emit('nimi:state-change', { snapshot: signOutStillPendingRevocation });

    expect(isNimiRevocationLocked()).toBe(true);
    expect(getNimiSessionState().revoked).toBe(true);
    expect(clearedSpy).toHaveBeenCalledTimes(1);

    // 2. nimi:state-change-only explicit signed-out AFTER revoked (with revoked: false) unlocks & cleans up
    const explicitSignedOutSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    };
    shell.snapshot = explicitSignedOutSnapshot;
    shell.emit('nimi:state-change', { snapshot: explicitSignedOutSnapshot });

    expect(isNimiRevocationLocked()).toBe(false);
    expect(getNimiSessionState().revoked).toBe(false);
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(clearedSpy).toHaveBeenCalledTimes(2);
    expect(clearedSpy).toHaveBeenLastCalledWith('Nimi session signed out');

    // Duplicate sign-out completion snapshot (e.g., busy: 'none') must NOT double-fire notifyCleared
    shell.emit('nimi:state-change', { snapshot: explicitSignedOutSnapshot });
    expect(clearedSpy).toHaveBeenCalledTimes(2);

    // 3. Reconnect, then manual-disconnect, then nimi:state-change-only explicit signed-out
    const { scope: conn2, controller: ctrl2 } = makeFakeScope('connection-2', { storage });
    const reconnectedSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: identity1,
      runtime: { status: 'connected', scope: conn2 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: conn2 },
    };
    shell.snapshot = reconnectedSnapshot;
    shell.emit('nimi:scope-change', {
      scope: conn2,
      viewKey: 'web-1-1',
      retained: false,
      reason: 'connected',
    });
    shell.emit('nimi:state-change', { snapshot: reconnectedSnapshot });
    expect(getNimiSessionState().connected).toBe(true);
    expect(clearedSpy).toHaveBeenCalledTimes(2);

    // Manual disconnect clears scope/viewKey and sets hadAuthenticatedSession = false
    ctrl2.abort('manual-disconnect');
    const manualDisconnectSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: identity1,
      runtime: { status: 'disconnected', reason: 'manual-disconnect' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    };
    shell.snapshot = manualDisconnectSnapshot;
    shell.emit('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'manual-disconnect',
    });
    shell.emit('nimi:disconnected', { manual: true, retained: false });
    shell.emit('nimi:state-change', { snapshot: manualDisconnectSnapshot });

    expect(clearedSpy).toHaveBeenCalledTimes(3);
    expect(clearedSpy).toHaveBeenLastCalledWith('Nimi PC disconnected');
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();

    // Now nimi:state-change-only explicit signed-out AFTER manual-disconnect (even with hadAuthenticatedSession cleared)
    shell.snapshot = explicitSignedOutSnapshot;
    shell.emit('nimi:state-change', { snapshot: explicitSignedOutSnapshot });
    unsub();

    expect(clearedSpy).toHaveBeenCalledTimes(4);
    expect(clearedSpy).toHaveBeenLastCalledWith('Nimi session signed out');
    expect(isNimiRevocationLocked()).toBe(false);
    expect(getNimiSessionState().revoked).toBe(false);
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
  });
});
