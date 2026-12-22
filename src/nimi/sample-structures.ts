import type { BuiltInTrajectoryFormat } from '@molstar/plugin/state/formats/trajectory/catalog';
import type { Viewer } from '@molstar/viewer/app';
import sample1bnaUrl from '../../data/examples/1bna_confal_pyramids.cif?url';
import sample1cbsUrl from '../../data/examples/1cbs_full.bcif?url';
import sample1crnUrl from '../../data/examples/1crn.cif?url';
import sampleAfP53Url from '../../data/examples/AF-P04637-F1-model_v6.bcif?url';

export interface BundledSampleStructure {
  readonly key: string;
  readonly label: string;
  readonly entryId: string;
  readonly sourceKind: 'pdb' | 'alphafold';
  readonly reloadId: string;
  readonly format: BuiltInTrajectoryFormat;
  readonly isBinary: boolean;
  readonly url: string;
  readonly description: string;
}

export const BUNDLED_SAMPLE_STRUCTURES: readonly BundledSampleStructure[] = [
  {
    key: '1crn',
    label: '1CRN Crambin',
    entryId: '1CRN',
    sourceKind: 'pdb',
    reloadId: '1CRN',
    format: 'mmcif',
    isBinary: false,
    url: sample1crnUrl,
    description: 'High-resolution plant protein (0.94 Å, offline mmCIF)',
  },
  {
    key: '1cbs',
    label: '1CBS CRABP-II + Ligand',
    entryId: '1CBS',
    sourceKind: 'pdb',
    reloadId: '1CBS',
    format: 'mmcif',
    isBinary: true,
    url: sample1cbsUrl,
    description: 'Cellular retinoic-acid-binding protein + REA ligand (offline BinaryCIF)',
  },
  {
    key: 'p04637',
    label: 'AF-P04637 Human p53',
    entryId: 'AF-P04637-F1',
    sourceKind: 'alphafold',
    reloadId: 'P04637',
    format: 'mmcif',
    isBinary: true,
    url: sampleAfP53Url,
    description: 'AlphaFold DB Human p53 model with pLDDT confidence (offline BinaryCIF)',
  },
  {
    key: '1bna',
    label: '1BNA B-DNA Helix',
    entryId: '1BNA',
    sourceKind: 'pdb',
    reloadId: '1BNA',
    format: 'mmcif',
    isBinary: false,
    url: sample1bnaUrl,
    description: 'Dickerson-Drew B-DNA double helix (offline mmCIF)',
  },
];

export function findBundledSampleByKey(raw: string): BundledSampleStructure | undefined {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  return BUNDLED_SAMPLE_STRUCTURES.find(
    (item) =>
      item.key.toLowerCase() === normalized ||
      item.entryId.toLowerCase() === normalized ||
      item.reloadId.toLowerCase() === normalized,
  );
}

export function findBundledSampleByReloadId(
  sourceKind: 'pdb' | 'alphafold',
  reloadId: string,
): BundledSampleStructure | undefined {
  const normalized = reloadId.trim().toUpperCase();
  if (!normalized) return undefined;
  return BUNDLED_SAMPLE_STRUCTURES.find(
    (item) => item.sourceKind === sourceKind && item.reloadId.toUpperCase() === normalized,
  );
}

export function resolveBundledSampleUrl(sample: BundledSampleStructure): string {
  if (typeof window !== 'undefined' && typeof window.location?.href === 'string' && window.location.href) {
    try {
      return new URL(sample.url, window.location.href).href;
    } catch {
      return sample.url;
    }
  }
  return sample.url;
}

export async function loadBundledSample(
  viewer: Pick<Viewer, 'loadStructureFromUrl'>,
  sample: BundledSampleStructure,
): Promise<unknown> {
  return viewer.loadStructureFromUrl(resolveBundledSampleUrl(sample), sample.format, sample.isBinary, {
    label: sample.label,
  });
}
