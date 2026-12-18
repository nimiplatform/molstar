// @vitest-environment jsdom
import type { Viewer } from '@molstar/viewer/app';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { BehaviorSubject, Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NimiWorkbenchOverlay } from '../NimiWorkbenchOverlay.js';
import { resetNimiLifecycleForTests } from '../runtime.js';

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
    loadPdb: vi.fn(async () => undefined),
    loadAlphaFoldDb: vi.fn(async () => undefined),
  } as unknown as Viewer;
}

let mountNode: HTMLDivElement | null = null;

afterEach(() => {
  if (mountNode) {
    mountNode.remove();
    mountNode = null;
  }
  resetNimiLifecycleForTests();
});

describe('NimiWorkbenchOverlay keyboard isolation and model pill', () => {
  it('opens drawer with <nimi-model-pill slot-id="scientist"> and stops keyboard events from leaking to Mol* window listeners', async () => {
    mountNode = document.createElement('div');
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    const windowKeydownSpy = vi.fn();
    window.addEventListener('keydown', windowKeydownSpy);

    try {
      await act(async () => {
        root.render(<NimiWorkbenchOverlay viewer={createMockViewer()} />);
      });

      const launcherBtn = mountNode.querySelector('button.nimi-molstar-pill-primary') as HTMLButtonElement | null;
      expect(launcherBtn).not.toBeNull();

      await act(async () => {
        launcherBtn!.click();
      });

      const pill = mountNode.querySelector('nimi-model-pill');
      expect(pill).not.toBeNull();
      expect(pill?.getAttribute('slot-id')).toBe('scientist');

      const textarea = mountNode.querySelector('textarea[aria-label="Ask AI Structural Tutor"]') as HTMLTextAreaElement | null;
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
});
