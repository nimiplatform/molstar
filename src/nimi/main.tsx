import '@molstar/plugin-ui/skin/light.scss';
import { setDebugMode, setTimingMode, Viewer } from '@molstar/viewer/app';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { createBundledSamplesControl } from './BundledSamplesControl.js';
import { NimiWorkbenchOverlay } from './NimiWorkbenchOverlay.js';
import { initNimiLifecycle } from './runtime.js';
import { findBundledSampleByKey, loadBundledSample } from './sample-structures.js';

function getParam(name: string, regex: string): string {
  const r = new RegExp(`${name}=(${regex})[&]?`, 'i');
  return decodeURIComponent(((window.location.search || '').match(r) || [])[1] || '');
}

async function bootstrapMolstarWorkbench(): Promise<void> {
  // Passive Nimi shell attachment — never prompts for sign-in or blocks cold guest-preview open.
  initNimiLifecycle();

  const debugMode = getParam('debug-mode', '[^&]+').trim() === '1';
  if (debugMode) setDebugMode(debugMode);

  const timingMode = getParam('timing-mode', '[^&]+').trim() === '1';
  if (timingMode) setTimingMode(timingMode);

  const hideControls = getParam('hide-controls', '[^&]+').trim() === '1';
  const collapseLeftPanel = getParam('collapse-left-panel', '[^&]+').trim() === '1';
  const pdbProvider = getParam('pdb-provider', '[^&]+').trim().toLowerCase();
  const emdbProvider = getParam('emdb-provider', '[^&]+').trim().toLowerCase();
  const mapProvider = getParam('map-provider', '[^&]+').trim().toLowerCase();
  const pixelScale = getParam('pixel-scale', '[^&]+').trim();
  const pickScale = getParam('pick-scale', '[^&]+').trim();
  const transparency = getParam('transparency', '[^&]+').trim().toLowerCase();
  const graphicsBackend = getParam('graphics-backend', '[^&]+').trim().toLowerCase();
  const allowMajorPerformanceCaveat = getParam('allow-major-performance-caveat', '[^&]+').trim() === '1';
  const powerPreference = getParam('power-preference', '[^&]+').trim().toLowerCase();
  const illumination = getParam('illumination', '[^&]+').trim() === '1';
  const resolutionMode = getParam('resolution-mode', '[^&]+').trim().toLowerCase();
  const stats = getParam('stats', '[^&]+').trim() === '1';
  const viewportShowToggleFullscreen = getParam('show-toggle-fullscreen', '[^&]+').trim() === '1';
  // Keep remote Mol* state server opt-in so startup never makes unsolicited external network calls.
  const layoutShowRemoteState = getParam('show-remote-state', '[^&]+').trim() === '1';

  const viewer = await Viewer.create('app', {
    disabledExtensions: [],
    layoutShowControls: !hideControls,
    layoutShowRemoteState,
    viewportShowExpand: false,
    viewportShowToggleFullscreen,
    collapseLeftPanel,
    pdbProvider: (pdbProvider as 'pdbe' | 'rcsb') || 'pdbe',
    emdbProvider: (emdbProvider as 'pdbe' | 'rcsb') || 'pdbe',
    volumeStreamingServer:
      (mapProvider || 'pdbe') === 'rcsb' ? 'https://maps.rcsb.org' : 'https://www.ebi.ac.uk/pdbe/densities',
    pixelScale: Number.parseFloat(pixelScale) || 1,
    pickScale: Number.parseFloat(pickScale) || 0.25,
    transparency: (transparency as 'blended' | 'wboit' | 'dpoit' | undefined) || undefined,
    graphicsBackend: (graphicsBackend as 'auto' | 'webgl' | 'webgpu') || 'auto',
    allowMajorPerformanceCaveat,
    powerPreference: (powerPreference as WebGLPowerPreference) || 'high-performance',
    illumination,
    resolutionMode: (resolutionMode as 'auto' | 'scaled' | 'native') || 'auto',
    stats,
  });

  // Register offline bundled sample structures inside Mol*'s native Home left panel.
  viewer.plugin.customImportControls.set(
    'bundled-samples',
    createBundledSamplesControl(viewer) as unknown as new () => any,
  );
  viewer.plugin.state.behaviors.events.changed.next({
    state: viewer.plugin.state.behaviors,
    inTransaction: false,
  });

  // Expose live viewer handle cleanly for automation / upstream event compatibility.
  (window as unknown as { __molstarViewer?: Viewer }).__molstarViewer = viewer;
  window.dispatchEvent(new CustomEvent('molstarViewerCreated', { detail: { viewer } }));

  const overlayContainer = document.getElementById('nimi-workbench-root');
  if (overlayContainer) {
    createRoot(overlayContainer).render(
      <React.StrictMode>
        <NimiWorkbenchOverlay viewer={viewer} />
      </React.StrictMode>,
    );
  }

  // Optional offline bundled sample query param (?sample=1crn | 1cbs | p04637 | 1bna).
  const sampleParam = getParam('sample', '[^&]+').trim();
  if (sampleParam) {
    const sample = findBundledSampleByKey(sampleParam);
    if (sample) void loadBundledSample(viewer, sample);
  }

  // Preserve 100% of upstream Mol* Viewer URL query parameter loading behavior.
  const snapshotId = getParam('snapshot-id', '[^&]+').trim();
  if (snapshotId) void viewer.setRemoteSnapshot(snapshotId);

  const snapshotUrl = getParam('snapshot-url', '[^&]+').trim();
  const snapshotUrlType = (getParam('snapshot-url-type', '[^&]+').toLowerCase().trim() || 'molj') as 'molj' | 'molx';
  if (snapshotUrl && snapshotUrlType) void viewer.loadSnapshotFromUrl(snapshotUrl, snapshotUrlType);

  const structureUrl = getParam('structure-url', '[^&]+').trim();
  const structureUrlFormat = getParam('structure-url-format', '[a-z]+').toLowerCase().trim();
  const structureUrlIsBinary = getParam('structure-url-is-binary', '[^&]+').trim() === '1';
  if (structureUrl) {
    void viewer.loadStructureFromUrl(
      structureUrl,
      (structureUrlFormat as Parameters<Viewer['loadStructureFromUrl']>[1]) || 'mmcif',
      structureUrlIsBinary,
    );
  }

  const mvsUrl = getParam('mvs-url', '[^&]+').trim();
  const mvsData = getParam('mvs-data', '[^&]+').trim();
  const mvsFormat = (getParam('mvs-format', '[^&]+').trim() || 'mvsj') as 'mvsj' | 'mvsx';
  if (mvsUrl && mvsData) {
    console.error('Cannot specify mvs-url and mvs-data URL parameters at the same time. Ignoring both.');
  } else if (mvsUrl) {
    void viewer.loadMvsFromUrl(mvsUrl, mvsFormat);
  } else if (mvsData) {
    void viewer.loadMvsData(mvsData, mvsFormat);
  }

  const pdb = getParam('pdb', '[^&]+').trim();
  if (pdb) void viewer.loadPdb(pdb);

  const pdbIhm = getParam('pdb-ihm', '[^&]+').trim() || getParam('pdb-dev', '[^&]+').trim();
  if (pdbIhm) void viewer.loadPdbIhm(pdbIhm);

  const emdb = getParam('emdb', '[^&]+').trim();
  if (emdb) void viewer.loadEmdb(emdb);

  const afdb = getParam('afdb', '[^&]+').trim();
  if (afdb) void viewer.loadAlphaFoldDb(afdb);

  const modelArchive = getParam('model-archive', '[^&]+').trim();
  if (modelArchive) void viewer.loadModelArchive(modelArchive);

  const url = getParam('url', '[^&]+').trim();
  const urlFormat = getParam('url-format', '[^&]+').trim() || undefined;
  const urlIsBinary = getParam('url-is-binary', '[^&]+').trim() === '1';
  if (url && urlFormat) void viewer.loadUrl(url, urlFormat, urlIsBinary);

  window.addEventListener('unload', () => {
    viewer.dispose();
  });
}

void bootstrapMolstarWorkbench();
