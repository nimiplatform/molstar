// @vitest-environment jsdom
import type { Viewer } from '@molstar/viewer/app';
import type { NimiAppScope, NimiRequireRuntimeResult, NimiShellElement } from '@nimiplatform/app-shell';
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { BehaviorSubject, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NimiWorkbenchOverlay } from '../NimiWorkbenchOverlay.js';
import { clearGuestNotes, clearNotesCache, NOTES_DOC_FORMAT, NOTES_STORAGE_PATH, saveGuestNote } from '../notes-storage.js';
import {
  attachNimiShell,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  resetNimiLifecycleForTests,
  SCIENTIST_SLOT_ID,
  setRequireRuntimeOverride,
} from '../runtime.js';

function createMockViewer(): Viewer {
  const hierarchyBehavior = new BehaviorSubject({
    hierarchy: { trajectories: [], models: [], structures: [], refs: new Map() },
    trajectories: [],
    models: [],
    structures: [],
  });
  const selectionChanged = new Subject<undefined>();

  return {
    plugin: {
      managers: {
        structure: {
          hierarchy: {
            current: { trajectories: [], models: [], structures: [], refs: new Map() },
            behaviors: { selection: hierarchyBehavior },
          },
          selection: {
            entries: new Map(),
            events: { changed: selectionChanged },
          },
        },
      },
      state: {
        data: {
          tree: { transforms: new Map() },
        },
      },
    },
    loadStructureFromUrl: vi.fn(async () => undefined),
    loadPdb: vi.fn(async () => undefined),
    loadAlphaFoldDb: vi.fn(async () => undefined),
  } as unknown as Viewer;
}

function makeFakeOverlayShell(initialScope: NimiAppScope | null) {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  let currentScope = initialScope;

  return {
    get scope() {
      return currentScope;
    },
    set scope(next: NimiAppScope | null) {
      currentScope = next;
    },
    snapshot: {
      identity: {
        status: initialScope ? 'signed-in' : 'signed-out',
        user: initialScope ? { displayName: 'Linus Pauling', handle: 'pauling' } : null,
      },
      pendingRevocation: false,
    },
    getSlotState: vi.fn((slotId: string) =>
      slotId === SCIENTIST_SLOT_ID
        ? { modelName: 'test-bio-llm', source: 'cloud', posture: 'cloud-configured', ready: true }
        : null,
    ),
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
}

function makeFakeScopeWithNotes(viewKey: string, initialNotes: NimiJsonValue) {
  const controller = new AbortController();
  const docs = new Map<string, NimiJsonValue>([[NOTES_STORAGE_PATH, initialNotes]]);
  const scope = {
    viewKey,
    signal: controller.signal,
    client: {
      ai: { text: { streamTurn: vi.fn() } },
      storage: {
        readJson: vi.fn(async (path: string) => {
          if (!docs.has(path)) {
            throw Object.assign(new Error('not found'), { code: 'not-found' });
          }
          const value = structuredClone(docs.get(path)!);
          return { value, sizeBytes: JSON.stringify(value).length };
        }),
        writeJson: vi.fn(async (path: string, value: NimiJsonValue) => {
          const cloned = structuredClone(value);
          docs.set(path, cloned);
          return { value: cloned, sizeBytes: JSON.stringify(cloned).length };
        }),
        removeJson: vi.fn(async (path: string) => ({ removed: docs.delete(path) })),
      },
    },
  } as unknown as NimiAppScope;
  return { scope, controller, docs };
}

let mountNode: HTMLDivElement | null = null;

beforeEach(() => {
  resetNimiLifecycleForTests();
  clearNotesCache();
  clearGuestNotes();
});

afterEach(() => {
  if (mountNode) {
    mountNode.remove();
    mountNode = null;
  }
  resetNimiLifecycleForTests();
  clearNotesCache();
  clearGuestNotes();
});

describe('NimiWorkbenchOverlay non-intrusive contract, keyboard isolation, and disconnect resilience', () => {
  it('mounts passively with zero auto-connect, zero collapsed model pill, and stops keyboard events from leaking to Mol* window listeners', async () => {
    const requireSpy = vi.fn<() => Promise<NimiRequireRuntimeResult>>();
    setRequireRuntimeOverride(requireSpy);

    mountNode = document.createElement('div');
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    const windowKeydownSpy = vi.fn();
    window.addEventListener('keydown', windowKeydownSpy);

    try {
      await act(async () => {
        root.render(<NimiWorkbenchOverlay viewer={createMockViewer()} />);
      });

      // Passive startup: zero requireNimiRuntime, zero permanent model pill, zero status/guest banners.
      expect(requireSpy).not.toHaveBeenCalled();
      expect(mountNode.querySelector('nimi-model-pill')).toBeNull();
      expect(mountNode.textContent).not.toMatch(/Guest Preview Mode|Not connected to Nimi|Connected to Nimi/i);

      const launcherBtn = mountNode.querySelector('button.nimi-molstar-pill-primary') as HTMLButtonElement | null;
      expect(launcherBtn).not.toBeNull();

      await act(async () => {
        launcherBtn!.click();
      });

      // `<nimi-model-pill>` appears ONLY inside the on-demand AI drawer header.
      const header = mountNode.querySelector('header.nimi-molstar-header');
      const pill = header?.querySelector('nimi-model-pill');
      expect(pill).not.toBeNull();
      expect(pill?.getAttribute('slot-id')).toBe('scientist');

      const textarea = mountNode.querySelector(
        'textarea[aria-label="Ask AI Structural Tutor"]',
      ) as HTMLTextAreaElement | null;
      expect(textarea).not.toBeNull();

      await act(async () => {
        textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true }));
        textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
      });

      // Mol*'s InputObserver listens for keydown on `window`; typing in the AI drawer must never reach it.
      expect(windowKeydownSpy).not.toHaveBeenCalled();

      await act(async () => {
        root.unmount();
      });
    } finally {
      window.removeEventListener('keydown', windowKeydownSpy);
    }
  });

  it('returns quietly with zero redundant error/status notices when requireNimiRuntime reports connection-required', async () => {
    const requireSpy = vi.fn(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
      slotId: SCIENTIST_SLOT_ID,
    }));
    setRequireRuntimeOverride(requireSpy);

    mountNode = document.createElement('div');
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    await act(async () => {
      root.render(<NimiWorkbenchOverlay viewer={createMockViewer()} />);
    });

    // Open AI Tutor and click "Explain Structure" while disconnected
    const aiBtn = mountNode.querySelector('button.nimi-molstar-pill-primary') as HTMLButtonElement;
    await act(async () => {
      aiBtn.click();
    });

    const explainBtn = [...mountNode.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Explain Structure'),
    ) as HTMLButtonElement;
    await act(async () => {
      explainBtn.click();
    });

    expect(requireSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ai', slotId: SCIENTIST_SLOT_ID }),
    );
    expect(mountNode.querySelector('[role="alert"]')).toBeNull();
    expect(mountNode.querySelector('.nimi-molstar-notice')).toBeNull();

    // Switch to Saved Notes, draft a note, and click "Save to Nimi PC" while disconnected
    const notesTab = [...mountNode.querySelectorAll('button[role="tab"]')].find((b) =>
      b.textContent?.includes('Saved Notes'),
    ) as HTMLButtonElement;
    await act(async () => {
      notesTab.click();
    });

    // Zero model pill on Notes tab, zero guest status badges, constant native button copy
    expect(mountNode.querySelector('nimi-model-pill')).toBeNull();
    expect(mountNode.textContent).not.toMatch(/Guest local storage|Connect Nimi PC|Sync Nimi PC/i);

    const noteTextarea = mountNode.querySelector(
      'textarea[aria-label="Molecular study notes markdown"]',
    ) as HTMLTextAreaElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      nativeSetter.call(noteTextarea, 'Key hydrogen bond at His58.');
      noteTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const saveNimiBtn = [...mountNode.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save to Nimi PC',
    ) as HTMLButtonElement;
    await act(async () => {
      saveNimiBtn.click();
    });

    expect(requireSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'storage' }));
    expect(mountNode.querySelector('[role="alert"]')).toBeNull();
    expect(mountNode.querySelector('.nimi-molstar-notice')).toBeNull();
    expect(noteTextarea.value).toBe('Key hydrogen bond at His58.');

    await act(async () => {
      root.unmount();
    });
  });

  it('shows zero forced guest-import banners on sign-in, preserves notes on transient disconnect, and clears private Nimi PC notes only on explicit sign-out', async () => {
    saveGuestNote({
      title: 'Local Browser Draft',
      entryId: '1CRN',
      sourceKind: 'pdb',
      reloadId: '1CRN',
      metadataSummary: '0.94 Å',
      markdown: 'Local observation.',
    });

    const { scope } = makeFakeScopeWithNotes('acct-ui-1', {
      format: NOTES_DOC_FORMAT,
      revision: 1,
      updatedAt: '2026-12-18T10:00:00.000Z',
      items: [
        {
          id: 'note-pc-1',
          title: 'Private Nimi PC Heme Note',
          entryId: '4HHB',
          sourceKind: 'pdb',
          reloadId: '4HHB',
          metadataSummary: '1.74 Å · Ligands: HEM',
          markdown: 'Iron coordination geometry.',
          createdAt: '2026-12-18T10:00:00.000Z',
          updatedAt: '2026-12-18T10:00:00.000Z',
        },
      ],
    });

    const shell = makeFakeOverlayShell(scope);
    attachNimiShell(shell as unknown as NimiShellElement);

    mountNode = document.createElement('div');
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    await act(async () => {
      root.render(<NimiWorkbenchOverlay viewer={createMockViewer()} />);
    });

    // Open Saved Notes tab
    const notesLauncher = [...mountNode.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Notes',
    ) as HTMLButtonElement;
    await act(async () => {
      notesLauncher.click();
    });

    // Verify both Nimi PC note and local note render cleanly with ZERO forced guest-import banner
    expect(mountNode.textContent).toContain('Private Nimi PC Heme Note');
    expect(mountNode.textContent).toContain('Local Browser Draft');
    expect(mountNode.textContent).not.toMatch(/Import to Nimi PC|local guest note|Guest drafts are kept separate/i);

    // User is actively drafting a study note
    const noteTextarea = mountNode.querySelector(
      'textarea[aria-label="Molecular study notes markdown"]',
    ) as HTMLTextAreaElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      nativeSetter.call(noteTextarea, 'Unsaved active site draft');
      noteTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Transient disconnect -> preserves Nimi PC notes, local notes, and unsaved working draft
    await act(async () => {
      shell.scope = null;
      shell.emit('nimi:scope-change', {
        scope: null,
        viewKey: 'acct-ui-1',
        retained: true,
        reason: 'transient-disconnect',
      });
    });

    expect(mountNode.textContent).toContain('Private Nimi PC Heme Note');
    expect(mountNode.textContent).toContain('Local Browser Draft');
    expect(noteTextarea.value).toBe('Unsaved active site draft');

    // Explicit sign-out -> purges private Nimi PC notes while preserving local notes and unsaved working draft
    await act(async () => {
      shell.scope = null;
      shell.emit('nimi:scope-change', {
        scope: null,
        viewKey: null,
        retained: false,
        reason: 'signed-out',
      });
    });

    expect(mountNode.textContent).not.toContain('Private Nimi PC Heme Note');
    expect(mountNode.textContent).toContain('Local Browser Draft');
    expect(noteTextarea.value).toBe('Unsaved active site draft');

    await act(async () => {
      root.unmount();
    });
  });

  it('loads bundled offline sample structures via loadStructureFromUrl without external PDB fetch even when AI slot is unconfigured', async () => {
    const requireSpy = vi.fn(async () => ({
      ok: false as const,
      reason: 'slot-unconfigured' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
      slotId: SCIENTIST_SLOT_ID,
    }));
    setRequireRuntimeOverride(requireSpy);

    const viewer = createMockViewer();
    mountNode = document.createElement('div');
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    await act(async () => {
      root.render(<NimiWorkbenchOverlay viewer={viewer} />);
    });

    const aiBtn = mountNode.querySelector('button.nimi-molstar-pill-primary') as HTMLButtonElement;
    await act(async () => {
      aiBtn.click();
    });

    const crambinBtn = [...mountNode.querySelectorAll('button.nimi-molstar-starter-btn')].find((b) =>
      b.textContent?.includes('1CRN Crambin'),
    ) as HTMLButtonElement | undefined;
    expect(crambinBtn).toBeDefined();

    await act(async () => {
      crambinBtn!.click();
    });

    expect(viewer.loadStructureFromUrl).toHaveBeenCalledWith(
      expect.stringContaining('1crn'),
      'mmcif',
      false,
      { label: '1CRN Crambin' },
    );
    expect(viewer.loadPdb).not.toHaveBeenCalled();
    expect(requireSpy).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});
