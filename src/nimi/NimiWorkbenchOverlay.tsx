import type { Viewer } from '@molstar/viewer/app';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import './jsx.d.js';
import {
  connectAndListNimiNotes,
  deleteGuestNote,
  deleteNoteFromNimiPc,
  listNimiNotesPassive,
  type MolecularNoteEntry,
  readGuestNotes,
  saveGuestNote,
  saveNoteToNimiPc,
} from './notes-storage.js';
import {
  getNimiSessionState,
  type NimiSessionState,
  onNimiSessionCleared,
  SCIENTIST_SLOT_ID,
  subscribeNimiSession,
} from './runtime.js';
import {
  BUNDLED_SAMPLE_STRUCTURES,
  type BundledSampleStructure,
  findBundledSampleByReloadId,
  loadBundledSample,
} from './sample-structures.js';
import {
  formatTutorMarkdownExport,
  type ScientistActionMode,
  streamScientistTurn,
} from './scientist-client.js';
import {
  extractLiveStructureContext,
  type MolstarStructureContext,
  serializeStructureContextForPrompt,
} from './structure-context.js';
import './nimi-workbench.css';

type DrawerTab = 'tutor' | 'notes';

const EMPTY_CONTEXT: MolstarStructureContext = {
  structures: [],
  selectedResidues: [],
  totalSelectedAtoms: 0,
  truncatedSelection: false,
};

function formatRelativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.round(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ms).toLocaleDateString();
}

function downloadMarkdownFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sanitizeFilenamePart(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'molstar-notes'
  );
}

export interface NimiWorkbenchOverlayProps {
  readonly viewer: Viewer;
}

export function NimiWorkbenchOverlay({ viewer }: NimiWorkbenchOverlayProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<DrawerTab>('tutor');
  const [session, setSession] = useState<NimiSessionState>(() => getNimiSessionState());
  const [structureCtx, setStructureCtx] = useState<MolstarStructureContext>(() => {
    try {
      return extractLiveStructureContext(viewer.plugin);
    } catch {
      return EMPTY_CONTEXT;
    }
  });

  // Loading starter/bookmark state
  const [loadingEntry, setLoadingEntry] = useState<string | null>(null);
  const [viewerNotice, setViewerNotice] = useState<string | null>(null);

  // AI Structural Tutor state
  const [question, setQuestion] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [activeMode, setActiveMode] = useState<ScientistActionMode | null>(null);
  const [tutorOutput, setTutorOutput] = useState('');
  const [tutorError, setTutorError] = useState<string | null>(null);
  const [tutorStatus, setTutorStatus] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Saved Notes & Bookmarks state
  const [nimiNotes, setNimiNotes] = useState<readonly MolecularNoteEntry[]>([]);
  const [guestNotes, setGuestNotes] = useState<readonly MolecularNoteEntry[]>(() => readGuestNotes());
  const [notesBusy, setNotesBusy] = useState(false);
  const [notesError, setNotesError] = useState<string | null>(null);
  const [notesStatus, setNotesStatus] = useState<string | null>(null);
  const [editingNote, setEditingNote] = useState<{ readonly id: string; readonly target: 'local' | 'nimi-pc' } | null>(
    null,
  );
  const [noteTitle, setNoteTitle] = useState('');
  const [noteMarkdown, setNoteMarkdown] = useState('');

  const primaryStructure = structureCtx.structures[0] ?? null;

  const refreshStructureContext = useCallback(() => {
    try {
      setStructureCtx(extractLiveStructureContext(viewer.plugin));
    } catch {
      setStructureCtx(EMPTY_CONTEXT);
    }
  }, [viewer.plugin]);

  // Subscribe to Mol* live hierarchy & selection changes
  useEffect(() => {
    refreshStructureContext();
    const subs = [
      viewer.plugin.managers.structure.hierarchy.behaviors.selection.subscribe(() => {
        refreshStructureContext();
      }),
      viewer.plugin.managers.structure.selection.events.changed.subscribe(() => {
        refreshStructureContext();
      }),
    ];
    return () => {
      for (const sub of subs) sub.unsubscribe();
    };
  }, [viewer.plugin, refreshStructureContext]);

  // Subscribe to passive Nimi session updates and explicit sign-out/revocation cleanup
  useEffect(() => {
    const unsubSession = subscribeNimiSession((next) => {
      setSession(next);
    });
    const unsubCleared = onNimiSessionCleared(() => {
      abortRef.current?.abort('session-cleared');
      abortRef.current = null;
      setStreaming(false);
      setActiveMode(null);
      setTutorOutput('');
      setTutorError(null);
      setTutorStatus(null);
      setNimiNotes([]);
      setNotesError(null);
      setNotesStatus(null);
      setEditingNote((prev) => (prev?.target === 'nimi-pc' ? null : prev));
      setGuestNotes(readGuestNotes());
    });
    return () => {
      unsubSession();
      unsubCleared();
    };
  }, []);

  // Passively hydrate Nimi PC notes ONLY when already connected (never opens Nimi Center).
  // Never clear retained Nimi PC notes on transient disconnect; private cache clearing runs
  // exclusively via `onNimiSessionCleared` on explicit sign-out, revocation, or account switch.
  useEffect(() => {
    if (!session.connected) {
      return;
    }
    let cancelled = false;
    void listNimiNotesPassive()
      .then((res) => {
        if (cancelled) return;
        if (res.connected) {
          setNimiNotes(res.items);
        }
      })
      .catch(() => {
        // Non-fatal passive read error; user can retry explicitly in Saved Notes tab.
      });
    return () => {
      cancelled = true;
    };
  }, [session.connected, session.viewKey]);

  const handleLoadBundledSample = useCallback(
    async (sample: BundledSampleStructure) => {
      setLoadingEntry(`sample:${sample.key}`);
      setViewerNotice(null);
      try {
        await loadBundledSample(viewer, sample);
        refreshStructureContext();
        setViewerNotice(`Loaded bundled sample ${sample.label}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setViewerNotice(`Failed to load ${sample.entryId}: ${msg}`);
      } finally {
        setLoadingEntry(null);
      }
    },
    [viewer, refreshStructureContext],
  );

  const handleLoadStructure = useCallback(
    async (kind: 'pdb' | 'alphafold', id: string) => {
      const normalized = id.trim();
      if (!normalized) return;
      const bundled = findBundledSampleByReloadId(kind, normalized);
      if (bundled) {
        await handleLoadBundledSample(bundled);
        return;
      }
      setLoadingEntry(`${kind}:${normalized}`);
      setViewerNotice(null);
      try {
        if (kind === 'pdb') {
          await viewer.loadPdb(normalized.toLowerCase());
        } else {
          await viewer.loadAlphaFoldDb(normalized.toUpperCase());
        }
        refreshStructureContext();
        setViewerNotice(
          `Loaded ${kind === 'pdb' ? `PDB ${normalized.toUpperCase()}` : `AlphaFold ${normalized.toUpperCase()}`}.`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setViewerNotice(`Failed to load ${normalized}: ${msg}`);
      } finally {
        setLoadingEntry(null);
      }
    },
    [viewer, refreshStructureContext, handleLoadBundledSample],
  );

  const runScientistAction = useCallback(
    async (mode: ScientistActionMode, customPrompt?: string) => {
      const promptText = customPrompt ?? (mode === 'ask' ? question : '');
      if (mode === 'ask' && !promptText.trim()) {
        setTutorError('Enter a chemistry or structural biology question first.');
        return;
      }

      abortRef.current?.abort('superseded');
      const controller = new AbortController();
      abortRef.current = controller;

      const liveCtx = extractLiveStructureContext(viewer.plugin);
      setStructureCtx(liveCtx);

      setStreaming(true);
      setActiveMode(mode);
      setTutorError(null);
      setTutorStatus(null);

      let receivedFirstDelta = false;
      try {
        const result = await streamScientistTurn({
          mode,
          prompt: promptText,
          context: liveCtx,
          signal: controller.signal,
          onDelta: (delta) => {
            if (!receivedFirstDelta) {
              receivedFirstDelta = true;
              setTutorOutput(delta);
            } else {
              setTutorOutput((prev) => prev + delta);
            }
          },
        });

        if (result.ok) {
          setTutorOutput(result.text);
          setTutorStatus(
            result.finishReason === 'length'
              ? 'Response reached length limit. Ask a follow-up question to continue.'
              : null,
          );
          if (mode === 'ask') setQuestion('');
        } else if ('blocked' in result && result.blocked) {
          // `<nimi-shell>` handles contextual Nimi Center guidance; return silently without redundant banners.
          return;
        } else if ('cancelled' in result && result.cancelled) {
          setTutorStatus(result.partialText ? 'Generation stopped.' : null);
        }
      } catch (err) {
        setTutorError(err instanceof Error ? err.message : 'Failed to run AI Structural Tutor.');
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setStreaming(false);
        setActiveMode(null);
      }
    },
    [question, viewer.plugin],
  );

  const handleStopStream = useCallback(() => {
    abortRef.current?.abort('user-stop');
  }, []);

  const handleExportTutorMarkdown = useCallback(() => {
    if (!tutorOutput.trim()) return;
    const md = formatTutorMarkdownExport({
      title: primaryStructure ? `${primaryStructure.entryId} — ${primaryStructure.title}` : 'Mol* AI Structural Tutor',
      context: structureCtx,
      body: tutorOutput,
    });
    const base = primaryStructure ? `${primaryStructure.entryId}-tutor-notes` : 'molstar-tutor-notes';
    downloadMarkdownFile(`${sanitizeFilenamePart(base)}.md`, md);
    setTutorStatus('Exported Markdown file.');
  }, [primaryStructure, structureCtx, tutorOutput]);

  const handleCopyTutorToNoteEditor = useCallback(() => {
    if (!tutorOutput.trim()) return;
    setEditingNote(null);
    setNoteTitle(
      primaryStructure ? `${primaryStructure.entryId} — ${primaryStructure.title.slice(0, 64)}` : 'Molecular Study Note',
    );
    setNoteMarkdown(tutorOutput.trim());
    setTab('notes');
    setNotesError(null);
    setNotesStatus('Draft populated from AI Tutor output. Click Save to store it.');
  }, [primaryStructure, tutorOutput]);

  const buildNotePayload = useCallback(
    (target: 'local' | 'nimi-pc') => {
      const liveCtx = extractLiveStructureContext(viewer.plugin);
      setStructureCtx(liveCtx);
      const primary = liveCtx.structures[0] ?? null;
      const entryId = primary?.entryId ?? 'General';
      const sourceKind = primary?.sourceKind ?? 'local';
      const reloadId = primary?.reloadId ?? null;
      const metadataSummary = primary
        ? [
            primary.title !== primary.entryId ? primary.title : '',
            primary.experimentalMethod ?? (primary.hasAlphaFoldPlddt ? 'AlphaFold DB' : primary.sourceFormat),
            primary.resolutionAngstrom ? `${primary.resolutionAngstrom} Å` : '',
            `${primary.polymerChains.length} chain${primary.polymerChains.length === 1 ? '' : 's'}`,
            primary.ligands.length > 0
              ? `Ligands: ${primary.ligands.slice(0, 5).map((l) => l.compId).join(', ')}`
              : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : 'No 3D structure loaded';

      return {
        id: editingNote?.target === target ? editingNote.id : undefined,
        title: noteTitle.trim() || (primary ? `${primary.entryId} Study Note` : 'Molecular Study Note'),
        entryId,
        sourceKind,
        reloadId,
        metadataSummary,
        markdown: noteMarkdown.trim() || (primary ? serializeStructureContextForPrompt(liveCtx) : ''),
      };
    },
    [editingNote, noteMarkdown, noteTitle, viewer.plugin],
  );

  const handleSaveToNimiPc = useCallback(async () => {
    setNotesBusy(true);
    setNotesError(null);
    setNotesStatus(null);
    try {
      const payload = buildNotePayload('nimi-pc');
      const result = await saveNoteToNimiPc(payload);
      if (result.status === 'saved') {
        setNimiNotes(result.items);
        setEditingNote(null);
        setNoteTitle('');
        setNoteMarkdown('');
        setNotesStatus(`Saved "${result.note.title}" to Nimi PC.`);
      }
      // On `connection-required`, `<nimi-shell>` opens Nimi Center; return silently.
    } catch (err) {
      setNotesError(err instanceof Error ? err.message : 'Failed to save note to Nimi PC.');
    } finally {
      setNotesBusy(false);
    }
  }, [buildNotePayload]);

  const handleSaveLocalNoteToNimiPc = useCallback(async (note: MolecularNoteEntry) => {
    setNotesBusy(true);
    setNotesError(null);
    setNotesStatus(null);
    try {
      const result = await saveNoteToNimiPc({
        title: note.title,
        entryId: note.entryId,
        sourceKind: note.sourceKind,
        reloadId: note.reloadId,
        metadataSummary: note.metadataSummary,
        markdown: note.markdown,
      });
      if (result.status === 'saved') {
        setNimiNotes(result.items);
        setNotesStatus(`Saved "${result.note.title}" to Nimi PC.`);
      }
    } catch (err) {
      setNotesError(err instanceof Error ? err.message : 'Failed to save note to Nimi PC.');
    } finally {
      setNotesBusy(false);
    }
  }, []);

  const handleSaveGuestNote = useCallback(() => {
    setNotesError(null);
    setNotesStatus(null);
    try {
      const payload = buildNotePayload('local');
      const result = saveGuestNote(payload);
      setGuestNotes(result.items);
      setEditingNote(null);
      setNoteTitle('');
      setNoteMarkdown('');
      setNotesStatus(`Saved "${result.note.title}" locally in this browser.`);
    } catch (err) {
      setNotesError(err instanceof Error ? err.message : 'Failed to save local note.');
    }
  }, [buildNotePayload]);

  const handleLoadNimiNotes = useCallback(async () => {
    setNotesBusy(true);
    setNotesError(null);
    setNotesStatus(null);
    try {
      const res = await connectAndListNimiNotes();
      if (res.status === 'connected') {
        setNimiNotes(res.items);
        setNotesStatus(`Loaded ${res.items.length} note${res.items.length === 1 ? '' : 's'} from Nimi PC.`);
      }
      // On `connection-required`, `<nimi-shell>` opens Nimi Center; return silently.
    } catch (err) {
      setNotesError(err instanceof Error ? err.message : 'Unable to load Nimi PC notes.');
    } finally {
      setNotesBusy(false);
    }
  }, []);

  const handleDeleteNote = useCallback(
    async (note: MolecularNoteEntry, target: 'local' | 'nimi-pc') => {
      setNotesError(null);
      setNotesStatus(null);
      if (target === 'local') {
        const next = deleteGuestNote(note.id);
        setGuestNotes(next);
        if (editingNote?.id === note.id && editingNote.target === 'local') setEditingNote(null);
        setNotesStatus(`Deleted local note "${note.title}".`);
        return;
      }
      setNotesBusy(true);
      try {
        const res = await deleteNoteFromNimiPc(note.id);
        if (res.status === 'deleted') {
          setNimiNotes(res.items);
          if (editingNote?.id === note.id && editingNote.target === 'nimi-pc') setEditingNote(null);
          setNotesStatus(`Deleted "${note.title}" from Nimi PC.`);
        }
        // On `connection-required`, `<nimi-shell>` opens Nimi Center; return silently.
      } catch (err) {
        setNotesError(err instanceof Error ? err.message : 'Failed to delete note from Nimi PC.');
      } finally {
        setNotesBusy(false);
      }
    },
    [editingNote],
  );

  // Prevent keyboard events inside the drawer from bubbling to Mol*'s window-level camera/canvas shortcuts.
  const isolateKeyboard = useCallback((event: React.KeyboardEvent) => {
    event.stopPropagation();
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
      setOpen(false);
    }
  }, []);

  const totalNotesCount = nimiNotes.length + guestNotes.length;

  const renderNoteCard = (note: MolecularNoteEntry, target: 'local' | 'nimi-pc') => {
    const canReload = (note.sourceKind === 'pdb' || note.sourceKind === 'alphafold') && note.reloadId;
    return (
      <article key={`${target}:${note.id}`} className="nimi-molstar-note-card">
        <div className="nimi-molstar-row-spread">
          <span className="nimi-molstar-note-title">{note.title}</span>
          <span className="nimi-molstar-note-meta">{formatRelativeTime(note.updatedAt)}</span>
        </div>
        {note.metadataSummary && <div className="nimi-molstar-note-meta">{note.metadataSummary}</div>}
        {note.markdown && <div className="nimi-molstar-note-preview">{note.markdown}</div>}
        <div className="nimi-molstar-row">
          {canReload && note.reloadId && (
            <button
              type="button"
              className="nimi-molstar-btn nimi-molstar-btn-primary nimi-molstar-btn-xs"
              disabled={loadingEntry !== null}
              onClick={() =>
                void handleLoadStructure(note.sourceKind === 'alphafold' ? 'alphafold' : 'pdb', note.reloadId!)
              }
            >
              {loadingEntry === `${note.sourceKind}:${note.reloadId}` ? 'Loading…' : `Load ${note.reloadId}`}
            </button>
          )}
          {target === 'local' && (
            <button
              type="button"
              className="nimi-molstar-btn nimi-molstar-btn-xs"
              disabled={notesBusy}
              onClick={() => void handleSaveLocalNoteToNimiPc(note)}
            >
              Save to Nimi PC
            </button>
          )}
          <button
            type="button"
            className="nimi-molstar-btn nimi-molstar-btn-xs"
            onClick={() => {
              setEditingNote({ id: note.id, target });
              setNoteTitle(note.title);
              setNoteMarkdown(note.markdown);
              setNotesStatus(`Editing "${note.title}".`);
            }}
          >
            Edit
          </button>
          <button
            type="button"
            className="nimi-molstar-btn nimi-molstar-btn-xs"
            onClick={() => {
              const md = `# ${note.title}\n\n- Entry: ${note.entryId}\n- Summary: ${note.metadataSummary}\n- Updated: ${note.updatedAt}\n\n${note.markdown}\n`;
              downloadMarkdownFile(`${sanitizeFilenamePart(note.title)}.md`, md);
            }}
          >
            Export .md
          </button>
          <button
            type="button"
            className="nimi-molstar-btn nimi-molstar-btn-danger nimi-molstar-btn-xs"
            disabled={notesBusy}
            onClick={() => void handleDeleteNote(note, target)}
          >
            Delete
          </button>
        </div>
      </article>
    );
  };

  return (
    <div className="nimi-molstar-root" data-nimi-workbench="molstar">
      {!open && (
        <div className="nimi-molstar-launcher" role="toolbar" aria-label="Nimi Structural Workbench">
          <button
            type="button"
            className="nimi-molstar-pill nimi-molstar-pill-primary"
            aria-expanded="false"
            aria-controls="nimi-molstar-drawer"
            onClick={() => {
              refreshStructureContext();
              setTab('tutor');
              setOpen(true);
            }}
          >
            <span aria-hidden="true">✦</span>
            <span>AI Tutor</span>
          </button>
          <button
            type="button"
            className="nimi-molstar-pill"
            aria-expanded="false"
            aria-controls="nimi-molstar-drawer"
            onClick={() => {
              refreshStructureContext();
              setTab('notes');
              setOpen(true);
            }}
          >
            <span>Notes</span>
          </button>
        </div>
      )}

      {open && (
        <aside
          id="nimi-molstar-drawer"
          className="nimi-molstar-drawer"
          aria-label="Nimi Structural Biology Workbench"
          onKeyDown={isolateKeyboard}
          onKeyUp={(e) => e.stopPropagation()}
          onKeyPress={(e) => e.stopPropagation()}
        >
          <header className="nimi-molstar-header">
            <div className="nimi-molstar-header-top">
              <div className="nimi-molstar-title-group">
                <div className="nimi-molstar-title">Structural Workbench</div>
                <div className="nimi-molstar-subtitle">Live Mol* metadata · AI Tutor &amp; Molecular Notes</div>
              </div>
              <button
                type="button"
                className="nimi-molstar-icon-btn"
                aria-label="Close Structural Workbench"
                title="Close drawer (Esc)"
                onClick={() => setOpen(false)}
              >
                ×
              </button>
            </div>
            {tab === 'tutor' && (
              <div className="nimi-molstar-header-slot">
                <nimi-model-pill slot-id={SCIENTIST_SLOT_ID} />
              </div>
            )}
          </header>

          <nav className="nimi-molstar-tabs" role="tablist" aria-label="Workbench sections">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'tutor'}
              className={`nimi-molstar-tab ${tab === 'tutor' ? 'is-active' : ''}`}
              onClick={() => setTab('tutor')}
            >
              ✦ AI Structural Tutor
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'notes'}
              className={`nimi-molstar-tab ${tab === 'notes' ? 'is-active' : ''}`}
              onClick={() => setTab('notes')}
            >
              Saved Notes ({totalNotesCount})
            </button>
          </nav>

          {/* Live Mol* Structure Context Bar */}
          <section className="nimi-molstar-context-bar" aria-label="Loaded structure context">
            {primaryStructure ? (
              <>
                <div className="nimi-molstar-context-top">
                  <span className="nimi-molstar-context-id" title={primaryStructure.entryId}>
                    {primaryStructure.entryId}
                    {primaryStructure.sourceKind === 'alphafold' ? ' (AlphaFold)' : ''}
                  </span>
                  <button
                    type="button"
                    className="nimi-molstar-btn nimi-molstar-btn-xs"
                    onClick={refreshStructureContext}
                    title="Refresh live Mol* structure metadata"
                  >
                    Refresh
                  </button>
                </div>
                {primaryStructure.title && primaryStructure.title !== primaryStructure.entryId && (
                  <div className="nimi-molstar-context-title" title={primaryStructure.title}>
                    {primaryStructure.title}
                  </div>
                )}
                <div className="nimi-molstar-badges">
                  <span className="nimi-molstar-badge">
                    {primaryStructure.polymerChains.length} chain
                    {primaryStructure.polymerChains.length === 1 ? '' : 's'}
                  </span>
                  <span className="nimi-molstar-badge">
                    {primaryStructure.atomCount.toLocaleString('en-US')} atoms
                  </span>
                  {primaryStructure.resolutionAngstrom !== null && (
                    <span className="nimi-molstar-badge">{primaryStructure.resolutionAngstrom} Å</span>
                  )}
                  {primaryStructure.ligands.slice(0, 4).map((lig) => (
                    <span
                      key={lig.compId}
                      className="nimi-molstar-badge is-ligand"
                      title={`${lig.name}${lig.formula ? ` (${lig.formula})` : ''}`}
                    >
                      Ligand: {lig.compId}
                    </span>
                  ))}
                  {structureCtx.selectedResidues.length > 0 && (
                    <span className="nimi-molstar-badge is-selection">
                      Selected: {structureCtx.selectedResidues.length} res
                    </span>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="nimi-molstar-context-top">
                  <span className="nimi-molstar-context-id">No structure loaded yet</span>
                  <button
                    type="button"
                    className="nimi-molstar-btn nimi-molstar-btn-xs"
                    onClick={refreshStructureContext}
                  >
                    Refresh
                  </button>
                </div>
                <div className="nimi-molstar-context-title">
                  Drop a local .pdb / .cif / .bcif / .mol2 / .sdf file onto the 3D canvas, or load a bundled offline sample:
                </div>
                <div className="nimi-molstar-starters">
                  {BUNDLED_SAMPLE_STRUCTURES.map((sample) => (
                    <button
                      key={sample.key}
                      type="button"
                      className="nimi-molstar-starter-btn"
                      title={sample.description}
                      disabled={loadingEntry !== null}
                      onClick={() => void handleLoadBundledSample(sample)}
                    >
                      {loadingEntry === `sample:${sample.key}` ? 'Loading…' : sample.label}
                    </button>
                  ))}
                </div>
              </>
            )}
            {viewerNotice && <div className="nimi-molstar-note-meta">{viewerNotice}</div>}
          </section>

          <div className="nimi-molstar-body">
            {tab === 'tutor' && (
              <>
                <div className="nimi-molstar-actions-grid">
                  <button
                    type="button"
                    className="nimi-molstar-action-btn"
                    disabled={streaming}
                    onClick={() => void runScientistAction('explain')}
                  >
                    {streaming && activeMode === 'explain' ? 'Explaining…' : 'Explain Structure'}
                  </button>
                  <button
                    type="button"
                    className="nimi-molstar-action-btn"
                    disabled={streaming}
                    onClick={() => void runScientistAction('ligands')}
                  >
                    {streaming && activeMode === 'ligands' ? 'Analyzing…' : 'Ligand Interactions'}
                  </button>
                  <button
                    type="button"
                    className="nimi-molstar-action-btn"
                    disabled={streaming}
                    onClick={() => void runScientistAction('study-guide')}
                  >
                    {streaming && activeMode === 'study-guide' ? 'Building…' : 'Study Guide'}
                  </button>
                  <button
                    type="button"
                    className="nimi-molstar-action-btn"
                    disabled={streaming}
                    onClick={() => void runScientistAction('mutations')}
                  >
                    {streaming && activeMode === 'mutations' ? 'Generating…' : 'Mutation Hypotheses'}
                  </button>
                </div>

                <form
                  className="nimi-molstar-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void runScientistAction('ask', question);
                  }}
                >
                  <textarea
                    className="nimi-molstar-textarea"
                    rows={3}
                    placeholder={
                      primaryStructure
                        ? `Ask about ${primaryStructure.entryId} (chains, active site, ligands, fold stability, mechanism)…`
                        : 'Ask a structural biology or chemistry question…'
                    }
                    aria-label="Ask AI Structural Tutor"
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !streaming) {
                        e.preventDefault();
                        void runScientistAction('ask', question);
                      }
                    }}
                  />
                  <div className="nimi-molstar-row-spread">
                    <span className="nimi-molstar-note-meta">Ctrl/Cmd+Enter to ask</span>
                    <div className="nimi-molstar-row">
                      {streaming && (
                        <button
                          type="button"
                          className="nimi-molstar-btn nimi-molstar-btn-danger"
                          onClick={handleStopStream}
                        >
                          Stop
                        </button>
                      )}
                      <button
                        type="submit"
                        className="nimi-molstar-btn nimi-molstar-btn-primary"
                        disabled={streaming || !question.trim()}
                      >
                        {streaming && activeMode === 'ask' ? 'Streaming…' : 'Ask Tutor'}
                      </button>
                    </div>
                  </div>
                </form>

                {tutorError && (
                  <div className="nimi-molstar-notice is-error" role="alert">
                    {tutorError}
                  </div>
                )}

                {tutorStatus && !tutorError && <div className="nimi-molstar-notice">{tutorStatus}</div>}

                {tutorOutput && (
                  <div className="nimi-molstar-output-card">
                    <div className="nimi-molstar-output-head">
                      <span>{streaming ? 'Streaming response…' : 'Tutor Response'}</span>
                      <div className="nimi-molstar-row">
                        <button
                          type="button"
                          className="nimi-molstar-btn nimi-molstar-btn-xs"
                          disabled={streaming}
                          onClick={handleCopyTutorToNoteEditor}
                        >
                          Save as Note
                        </button>
                        <button
                          type="button"
                          className="nimi-molstar-btn nimi-molstar-btn-xs"
                          disabled={streaming}
                          onClick={handleExportTutorMarkdown}
                        >
                          Export .md
                        </button>
                      </div>
                    </div>
                    <div className="nimi-molstar-markdown">
                      <Markdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                          a: ({ children, href, ...props }) => (
                            <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
                              {children}
                            </a>
                          ),
                        }}
                      >
                        {tutorOutput}
                      </Markdown>
                    </div>
                  </div>
                )}
              </>
            )}

            {tab === 'notes' && (
              <>
                <div className="nimi-molstar-form">
                  <input
                    type="text"
                    className="nimi-molstar-input"
                    aria-label="Molecular note title"
                    placeholder={
                      primaryStructure
                        ? `Title (default: ${primaryStructure.entryId} Study Note)`
                        : 'Note or bookmark title…'
                    }
                    value={noteTitle}
                    onChange={(e) => setNoteTitle(e.target.value)}
                  />
                  <textarea
                    className="nimi-molstar-textarea"
                    rows={4}
                    aria-label="Molecular study notes markdown"
                    placeholder="Record binding-site observations, catalytic residues, mutation ideas, or Markdown notes…"
                    value={noteMarkdown}
                    onChange={(e) => setNoteMarkdown(e.target.value)}
                  />
                  <div className="nimi-molstar-row-spread">
                    {editingNote ? (
                      <button
                        type="button"
                        className="nimi-molstar-btn nimi-molstar-btn-xs"
                        onClick={() => {
                          setEditingNote(null);
                          setNoteTitle('');
                          setNoteMarkdown('');
                        }}
                      >
                        Cancel Edit
                      </button>
                    ) : (
                      <span className="nimi-molstar-note-meta">
                        {primaryStructure?.reloadId
                          ? `Bookmark link: ${primaryStructure.sourceKind.toUpperCase()} ${primaryStructure.reloadId}`
                          : 'Saves current metadata + notes'}
                      </span>
                    )}
                    <div className="nimi-molstar-row">
                      <button
                        type="button"
                        className="nimi-molstar-btn"
                        disabled={notesBusy}
                        onClick={handleSaveGuestNote}
                      >
                        Save Locally
                      </button>
                      <button
                        type="button"
                        className="nimi-molstar-btn nimi-molstar-btn-primary"
                        disabled={notesBusy}
                        onClick={() => void handleSaveToNimiPc()}
                      >
                        {notesBusy ? 'Saving…' : 'Save to Nimi PC'}
                      </button>
                    </div>
                  </div>
                </div>

                {notesError && (
                  <div className="nimi-molstar-notice is-error" role="alert">
                    {notesError}
                  </div>
                )}

                {notesStatus && !notesError && <div className="nimi-molstar-notice">{notesStatus}</div>}

                <div className="nimi-molstar-row-spread">
                  <span className="nimi-molstar-notes-group-title">Study Notes</span>
                  <button
                    type="button"
                    className="nimi-molstar-btn nimi-molstar-btn-xs"
                    disabled={notesBusy}
                    onClick={() => void handleLoadNimiNotes()}
                  >
                    Load from Nimi PC
                  </button>
                </div>

                {totalNotesCount === 0 ? (
                  <div className="nimi-molstar-empty">
                    No saved molecular notes yet. Load a PDB/AlphaFold structure or drop a local file, then save notes
                    or bookmarks above.
                  </div>
                ) : (
                  <div className="nimi-molstar-notes-list">
                    {nimiNotes.length > 0 && (
                      <section className="nimi-molstar-notes-group" aria-label="Nimi PC saved notes">
                        {guestNotes.length > 0 && (
                          <div className="nimi-molstar-notes-group-title">Nimi PC ({nimiNotes.length})</div>
                        )}
                        {nimiNotes.map((note) => renderNoteCard(note, 'nimi-pc'))}
                      </section>
                    )}
                    {guestNotes.length > 0 && (
                      <section className="nimi-molstar-notes-group" aria-label="Local browser notes">
                        {nimiNotes.length > 0 && (
                          <div className="nimi-molstar-notes-group-title">This Browser ({guestNotes.length})</div>
                        )}
                        {guestNotes.map((note) => renderNoteCard(note, 'local'))}
                      </section>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
