import { MmcifFormat } from '@molstar/model/formats/structure/mmcif-format';
import {
  type ChainIndex,
  type ElementIndex,
  type Model,
  type ResidueIndex,
  StructureElement,
  StructureProperties,
  Unit,
} from '@molstar/model/model/structure';
import { MoleculeType } from '@molstar/model/model/structure/model/types';
import { QualityAssessment } from '@molstar/model-archive-extension/quality-assessment/prop';
import type { PluginContext } from '@molstar/plugin/context';

export type BookmarkSourceKind = 'pdb' | 'alphafold' | 'local';

export interface PolymerChainSummary {
  readonly chainId: string;
  readonly entityId: string;
  readonly description: string;
  readonly subtype: string;
  readonly residueCount: number;
  readonly sequencePreview: string;
}

export interface LigandSummary {
  readonly compId: string;
  readonly name: string;
  readonly formula: string;
  readonly chains: readonly string[];
  readonly count: number;
}

export interface SelectedResidueSummary {
  readonly structureLabel: string;
  readonly chainId: string;
  readonly compId: string;
  readonly seqId: number;
  readonly atomCount: number;
}

export interface LoadedStructureSummary {
  readonly entryId: string;
  readonly label: string;
  readonly title: string;
  readonly sourceKind: BookmarkSourceKind;
  readonly reloadId: string | null;
  readonly sourceFormat: string;
  readonly experimentalMethod: string | null;
  readonly resolutionAngstrom: number | null;
  readonly organism: string | null;
  readonly keywords: string | null;
  readonly hasAlphaFoldPlddt: boolean;
  readonly atomCount: number;
  readonly modelCount: number;
  readonly polymerChains: readonly PolymerChainSummary[];
  readonly ligands: readonly LigandSummary[];
  readonly waterCount: number;
}

export interface MolstarStructureContext {
  readonly structures: readonly LoadedStructureSummary[];
  readonly selectedResidues: readonly SelectedResidueSummary[];
  readonly totalSelectedAtoms: number;
  readonly truncatedSelection: boolean;
}

const WATER_COMP_IDS = new Set(['HOH', 'WAT', 'DOD', 'H2O', 'SOL']);
const MAX_CHAINS_IN_SUMMARY = 16;
const MAX_LIGANDS_IN_SUMMARY = 20;
const MAX_SELECTED_RESIDUES = 32;

const THREE_TO_ONE: Record<string, string> = {
  ALA: 'A',
  ARG: 'R',
  ASN: 'N',
  ASP: 'D',
  CYS: 'C',
  GLN: 'Q',
  GLU: 'E',
  GLY: 'G',
  HIS: 'H',
  ILE: 'I',
  LEU: 'L',
  LYS: 'K',
  MET: 'M',
  PHE: 'F',
  PRO: 'P',
  SER: 'S',
  THR: 'T',
  TRP: 'W',
  TYR: 'Y',
  VAL: 'V',
  SEC: 'U',
  PYL: 'O',
  MSE: 'M',
  DA: 'A',
  DC: 'C',
  DG: 'G',
  DT: 'T',
  A: 'A',
  C: 'C',
  G: 'G',
  U: 'U',
};

function cleanText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function firstNonEmpty(column: { rowCount: number; value(row: number): unknown } | undefined): string {
  if (!column || column.rowCount <= 0) return '';
  for (let i = 0; i < Math.min(column.rowCount, 12); i++) {
    const val = cleanText(column.value(i));
    if (val && val !== '?' && val !== '.') return val;
  }
  return '';
}

function firstPositiveFromCifCategory(
  categories: Record<string, { getField(name: string): { rowCount: number; float(row: number): number } | undefined } | undefined>,
  categoryName: string,
  fieldName: string,
): number | null {
  const field = categories[categoryName]?.getField(fieldName);
  if (!field || field.rowCount <= 0) return null;
  for (let i = 0; i < Math.min(field.rowCount, 8); i++) {
    const val = field.float(i);
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return Math.round(val * 100) / 100;
    }
  }
  return null;
}

function isPolymerMoleculeType(type: MoleculeType): boolean {
  return (
    type === MoleculeType.Protein ||
    type === MoleculeType.RNA ||
    type === MoleculeType.DNA ||
    type === MoleculeType.PNA ||
    type === MoleculeType.Saccharide
  );
}

function isWaterMoleculeType(type: MoleculeType, compId: string): boolean {
  return type === MoleculeType.Water || WATER_COMP_IDS.has(compId.toUpperCase());
}

/**
 * Infers whether a loaded structure came from AlphaFold DB, RCSB/PDBe, or a local/custom file,
 * and returns the clean reload identifier (`P01308` or `4HHB`) when reloadable.
 */
export function inferSourceReloadInfo(
  entryId: string,
  label: string,
  hasPlddt: boolean,
  downloadUrl?: string,
): { readonly sourceKind: BookmarkSourceKind; readonly reloadId: string | null } {
  const candidates = [downloadUrl ?? '', entryId, label].filter(Boolean);

  for (const raw of candidates) {
    const afMatch = /AF-([A-Z0-9]{6,10})-F\d+/i.exec(raw);
    if (afMatch?.[1]) {
      return { sourceKind: 'alphafold', reloadId: afMatch[1].toUpperCase() };
    }
  }

  if (downloadUrl && /alphafold\.ebi\.ac\.uk/i.test(downloadUrl)) {
    const idMatch = /AF-([A-Z0-9]+)/i.exec(downloadUrl);
    if (idMatch?.[1]) {
      return { sourceKind: 'alphafold', reloadId: idMatch[1].toUpperCase() };
    }
  }

  if (hasPlddt) {
    const uniprotMatch = /^([OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2})$/i.exec(
      entryId.trim(),
    );
    if (uniprotMatch?.[1]) {
      return { sourceKind: 'alphafold', reloadId: uniprotMatch[1].toUpperCase() };
    }
  }

  if (downloadUrl && /(?:rcsb\.org|ebi\.ac\.uk\/pdbe|files\.rcsb\.org|models\.rcsb\.org)/i.test(downloadUrl)) {
    const pdbUrlMatch = /\/([0-9][A-Za-z0-9]{3})(?:[._-]|$)/i.exec(downloadUrl);
    if (pdbUrlMatch?.[1]) {
      return { sourceKind: 'pdb', reloadId: pdbUrlMatch[1].toUpperCase() };
    }
  }

  const trimmedEntry = entryId.trim();
  if (/^[0-9][A-Za-z0-9]{3}$/.test(trimmedEntry)) {
    return { sourceKind: 'pdb', reloadId: trimmedEntry.toUpperCase() };
  }

  return { sourceKind: 'local', reloadId: null };
}

function findAncestorDownloadUrl(plugin: PluginContext, ref: string): string | undefined {
  const tree = plugin.state.data.tree;
  let currentRef: string | undefined = ref;
  let depth = 0;
  while (currentRef && depth < 12) {
    const transform = tree.transforms.get(currentRef);
    if (!transform) break;
    const params = transform.params as { url?: unknown } | undefined;
    if (params && typeof params.url === 'string' && params.url.startsWith('http')) {
      return params.url;
    }
    if (
      params &&
      params.url &&
      typeof params.url === 'object' &&
      'url' in params.url &&
      typeof (params.url as { url?: unknown }).url === 'string'
    ) {
      return (params.url as { url: string }).url;
    }
    if (transform.parent === currentRef) break;
    currentRef = transform.parent;
    depth++;
  }
  return undefined;
}

function extractPdbHeaderFallback(source: unknown): {
  readonly title: string;
  readonly method: string | null;
  readonly resolutionAngstrom: number | null;
} {
  const empty = { title: '', method: null, resolutionAngstrom: null };
  if (!source || typeof source !== 'object') return empty;
  const s = source as {
    kind?: unknown;
    data?: { lines?: { data?: { substring(start: number, end: number): string }; indices?: ArrayLike<number>; count?: number } };
  };
  if (s.kind !== 'pdb' || !s.data?.lines?.data || !s.data.lines.indices || !s.data.lines.count) {
    return empty;
  }

  const { data, indices, count } = s.data.lines;
  const maxLines = Math.min(count, 400);
  const titleParts: string[] = [];
  let method: string | null = null;
  let resolutionAngstrom: number | null = null;

  for (let i = 0; i < maxLines; i++) {
    const start = indices[2 * i];
    const end = indices[2 * i + 1];
    if (start === undefined || end === undefined || end <= start) continue;
    const line = data.substring(start, end);
    if (line.startsWith('ATOM  ') || line.startsWith('HETATM') || line.startsWith('MODEL ')) break;
    if (line.startsWith('TITLE ')) {
      const part = cleanText(line.slice(10));
      if (part) titleParts.push(part);
    } else if (line.startsWith('EXPDTA') && !method) {
      method = cleanText(line.slice(10)) || null;
    } else if (line.startsWith('REMARK   2 RESOLUTION.') && resolutionAngstrom === null) {
      const match = /([0-9]+(?:\.[0-9]+)?)\s+ANGSTROMS/i.exec(line);
      if (match?.[1]) {
        const val = Number.parseFloat(match[1]);
        if (Number.isFinite(val) && val > 0) resolutionAngstrom = Math.round(val * 100) / 100;
      }
    }
  }

  return {
    title: cleanText(titleParts.join(' ')),
    method,
    resolutionAngstrom,
  };
}

function summarizeModel(
  model: Model,
  structureLabel: string,
  atomCount: number,
  modelCount: number,
  downloadUrl?: string,
): LoadedStructureSummary {
  const rawEntryId = cleanText(model.entryId || model.entry || structureLabel || 'Untitled');
  const label = cleanText(structureLabel || model.label || rawEntryId);

  let title = '';
  let experimentalMethod: string | null = null;
  let resolutionAngstrom: number | null = null;
  let organism: string | null = null;
  let keywords: string | null = null;
  let sourceFormat = model.sourceData.kind;

  if (MmcifFormat.is(model.sourceData)) {
    sourceFormat = model.sourceData.data.source?.kind ?? 'mmCIF';
    const db = model.sourceData.data.db;
    const categories = model.sourceData.data.frame?.categories;
    title = firstNonEmpty(db.struct?.title);
    experimentalMethod = firstNonEmpty(db.exptl?.method) || null;
    resolutionAngstrom = categories
      ? (firstPositiveFromCifCategory(categories, 'refine', 'ls_d_res_high') ??
        firstPositiveFromCifCategory(categories, 'em_3d_reconstruction', 'resolution') ??
        null)
      : null;
    organism =
      firstNonEmpty(db.entity_src_gen?.pdbx_gene_src_scientific_name) ||
      firstNonEmpty(db.entity_src_nat?.pdbx_organism_scientific) ||
      null;
    keywords = firstNonEmpty(db.struct_keywords?.pdbx_keywords) || firstNonEmpty(db.struct_keywords?.text) || null;

    if (!title || !experimentalMethod || resolutionAngstrom === null) {
      const pdbFallback = extractPdbHeaderFallback(model.sourceData.data.source);
      if (!title && pdbFallback.title) title = pdbFallback.title;
      if (!experimentalMethod && pdbFallback.method) experimentalMethod = pdbFallback.method;
      if (resolutionAngstrom === null && pdbFallback.resolutionAngstrom !== null) {
        resolutionAngstrom = pdbFallback.resolutionAngstrom;
      }
    }
  }

  let hasAlphaFoldPlddt = false;
  try {
    hasAlphaFoldPlddt = QualityAssessment.isApplicable(model, 'pLDDT');
  } catch {
    hasAlphaFoldPlddt = false;
  }

  const { sourceKind, reloadId } = inferSourceReloadInfo(rawEntryId, label, hasAlphaFoldPlddt, downloadUrl);

  const hierarchy = model.atomicHierarchy;
  const { chains, atoms, chainAtomSegments, residueAtomSegments, derived, index } = hierarchy;
  const chemMap = model.properties.chemicalComponentMap;
  const entityData = model.entities.data;
  const entitySubtype = model.entities.subtype;

  const polymerChains: PolymerChainSummary[] = [];
  const ligandAccumulator = new Map<
    string,
    { compId: string; name: string; formula: string; chains: Set<string>; count: number }
  >();
  let waterCount = 0;

  const chainCount = chainAtomSegments.count;
  const residueIndexByAtom = residueAtomSegments.index;
  const residueOffsets = residueAtomSegments.offsets;
  const chainOffsets = chainAtomSegments.offsets;

  for (let c = 0; c < chainCount; c++) {
    const cI = c as ChainIndex;
    const atomStart = chainOffsets[c];
    const atomEnd = chainOffsets[c + 1];
    if (atomStart >= atomEnd) continue;

    const rStart = residueIndexByAtom[atomStart] as number;
    const rEnd = (residueIndexByAtom[atomEnd - 1] as number) + 1;
    const chainId = cleanText(chains.auth_asym_id.value(cI)) || cleanText(chains.label_asym_id.value(cI)) || '?';
    const entityKey = index.getEntityFromChain(cI);
    const entityId = entityKey >= 0 ? cleanText(entityData.id.value(entityKey)) : '';
    const entityType = entityKey >= 0 ? cleanText(entityData.type.value(entityKey)).toLowerCase() : '';
    const entityDesc = entityKey >= 0 ? cleanText(entityData.pdbx_description.value(entityKey)) : '';
    const subtype = entityKey >= 0 ? cleanText(entitySubtype.value(entityKey)) : '';

    let polymerResidues = 0;
    let sequencePreview = '';

    for (let r = rStart; r < rEnd; r++) {
      const rI = r as ResidueIndex;
      const firstAtom = residueOffsets[r] as ElementIndex;
      const compId = cleanText(atoms.label_comp_id.value(firstAtom)) || cleanText(atoms.auth_comp_id.value(firstAtom));
      const molType = derived.residue.moleculeType[rI];

      if (isWaterMoleculeType(molType, compId)) {
        waterCount++;
        continue;
      }

      if (entityType === 'polymer' || (entityType === '' && isPolymerMoleculeType(molType))) {
        polymerResidues++;
        if (sequencePreview.length < 24) {
          sequencePreview += THREE_TO_ONE[compId.toUpperCase()] ?? 'X';
        }
        continue;
      }

      if (compId) {
        const key = compId.toUpperCase();
        const chem = chemMap.get(compId) ?? chemMap.get(key);
        const existing = ligandAccumulator.get(key);
        if (existing) {
          existing.count++;
          existing.chains.add(chainId);
        } else {
          ligandAccumulator.set(key, {
            compId: key,
            name: cleanText(chem?.name) || entityDesc || key,
            formula: cleanText(chem?.formula),
            chains: new Set([chainId]),
            count: 1,
          });
        }
      }
    }

    if (polymerResidues > 0 && polymerChains.length < MAX_CHAINS_IN_SUMMARY) {
      polymerChains.push({
        chainId,
        entityId,
        description: entityDesc || 'Polymer chain',
        subtype: subtype || entityType || 'polymer',
        residueCount: polymerResidues,
        sequencePreview: polymerResidues > sequencePreview.length ? `${sequencePreview}…` : sequencePreview,
      });
    }
  }

  const ligands: LigandSummary[] = [...ligandAccumulator.values()]
    .sort((a, b) => b.count - a.count || a.compId.localeCompare(b.compId))
    .slice(0, MAX_LIGANDS_IN_SUMMARY)
    .map((item) => ({
      compId: item.compId,
      name: item.name,
      formula: item.formula,
      chains: [...item.chains].sort(),
      count: item.count,
    }));

  return {
    entryId: rawEntryId,
    label,
    title: title || label,
    sourceKind,
    reloadId,
    sourceFormat,
    experimentalMethod,
    resolutionAngstrom,
    organism,
    keywords,
    hasAlphaFoldPlddt,
    atomCount,
    modelCount,
    polymerChains,
    ligands,
    waterCount,
  };
}

function extractSelectionSummary(plugin: PluginContext): {
  readonly selectedResidues: readonly SelectedResidueSummary[];
  readonly totalSelectedAtoms: number;
  readonly truncatedSelection: boolean;
} {
  const residueMap = new Map<
    string,
    { structureLabel: string; chainId: string; compId: string; seqId: number; atomCount: number }
  >();
  let totalSelectedAtoms = 0;
  let truncatedSelection = false;

  const entries = plugin.managers.structure.selection.entries;
  entries.forEach((entry) => {
    const loci = entry.selection;
    if (!loci || StructureElement.Loci.isEmpty(loci)) return;
    totalSelectedAtoms += StructureElement.Loci.size(loci);
    const structureLabel = cleanText(loci.structure.models[0]?.entryId || loci.structure.label || 'Structure');

    StructureElement.Loci.forEachLocation(loci, (loc) => {
      if (!Unit.isAtomic(loc.unit)) return;
      const chainId =
        cleanText(StructureProperties.chain.auth_asym_id(loc)) ||
        cleanText(StructureProperties.chain.label_asym_id(loc)) ||
        '?';
      const compId = cleanText(StructureProperties.atom.label_comp_id(loc));
      const seqId = StructureProperties.residue.auth_seq_id(loc);
      const key = `${structureLabel}:${chainId}:${compId}:${seqId}`;
      const existing = residueMap.get(key);
      if (existing) {
        existing.atomCount++;
      } else if (residueMap.size < MAX_SELECTED_RESIDUES) {
        residueMap.set(key, {
          structureLabel,
          chainId,
          compId,
          seqId,
          atomCount: 1,
        });
      } else {
        truncatedSelection = true;
      }
    });
  });

  return {
    selectedResidues: [...residueMap.values()],
    totalSelectedAtoms,
    truncatedSelection,
  };
}

/**
 * Reads live macromolecular metadata from `plugin.managers.structure.hierarchy.current`
 * and `plugin.managers.structure.selection.entries`. Works identically for RCSB PDB,
 * PDBe, AlphaFold DB, and local dropped `.pdb`/`.cif`/`.bcif`/`.mol2`/`.sdf` files.
 */
export function extractLiveStructureContext(plugin: PluginContext): MolstarStructureContext {
  const structureRefs = plugin.managers.structure.hierarchy.current.structures;
  const structures: LoadedStructureSummary[] = [];

  for (const structRef of structureRefs) {
    const structure = structRef.cell.obj?.data;
    if (!structure || structure.models.length === 0) continue;
    const primaryModel = structure.models[0];
    const downloadUrl = findAncestorDownloadUrl(plugin, structRef.cell.transform.ref);
    structures.push(
      summarizeModel(
        primaryModel,
        structRef.cell.obj?.label ?? primaryModel.label,
        structure.elementCount,
        structure.models.length,
        downloadUrl,
      ),
    );
  }

  const selection = extractSelectionSummary(plugin);

  return {
    structures,
    selectedResidues: selection.selectedResidues,
    totalSelectedAtoms: selection.totalSelectedAtoms,
    truncatedSelection: selection.truncatedSelection,
  };
}

/**
 * Formats the live structure snapshot as a structured scientific context block for the AI Tutor.
 */
export function serializeStructureContextForPrompt(ctx: MolstarStructureContext): string {
  if (ctx.structures.length === 0) {
    return 'Currently loaded Mol* scene: Empty (no 3D molecular structure loaded yet).';
  }

  const lines: string[] = [
    `Currently loaded Mol* scene: ${ctx.structures.length} structure${ctx.structures.length === 1 ? '' : 's'}`,
  ];

  ctx.structures.forEach((s, index) => {
    lines.push('');
    lines.push(`### Structure ${index + 1}: ${s.entryId}${s.title && s.title !== s.entryId ? ` — ${s.title}` : ''}`);
    const metaParts: string[] = [`Format: ${s.sourceFormat}`, `Atoms: ${s.atomCount.toLocaleString('en-US')}`];
    if (s.sourceKind === 'alphafold' || s.hasAlphaFoldPlddt) {
      metaParts.push('Source: AlphaFold DB (pLDDT confidence available)');
    } else if (s.sourceKind === 'pdb') {
      metaParts.push(`PDB ID: ${s.reloadId ?? s.entryId}`);
    } else {
      metaParts.push('Source: Local / custom structure');
    }
    if (s.experimentalMethod) metaParts.push(`Method: ${s.experimentalMethod}`);
    if (s.resolutionAngstrom !== null) metaParts.push(`Resolution: ${s.resolutionAngstrom} Å`);
    if (s.organism) metaParts.push(`Organism: ${s.organism}`);
    if (s.keywords) metaParts.push(`Keywords: ${s.keywords}`);
    lines.push(`- ${metaParts.join(' | ')}`);

    if (s.polymerChains.length > 0) {
      lines.push(`- Polymer chains (${s.polymerChains.length}):`);
      for (const chain of s.polymerChains) {
        const seqPart = chain.sequencePreview ? ` (N-term: ${chain.sequencePreview})` : '';
        lines.push(
          `  - Chain ${chain.chainId} [${chain.subtype}, ${chain.residueCount} residues]: ${chain.description}${seqPart}`,
        );
      }
    } else {
      lines.push('- Polymer chains: none (small molecule or non-polymer assembly)');
    }

    if (s.ligands.length > 0) {
      lines.push(`- Non-polymer ligands / cofactors / ions (${s.ligands.length} unique):`);
      for (const lig of s.ligands) {
        const formulaPart = lig.formula ? ` [${lig.formula}]` : '';
        const chainPart = lig.chains.length > 0 ? ` on chain(s) ${lig.chains.join(', ')}` : '';
        lines.push(`  - ${lig.compId} (${lig.name}${formulaPart}) ×${lig.count}${chainPart}`);
      }
    } else {
      lines.push('- Non-polymer ligands / cofactors: none detected');
    }

    if (s.waterCount > 0) {
      lines.push(`- Crystallographic / solvent water molecules: ${s.waterCount}`);
    }
  });

  if (ctx.selectedResidues.length > 0) {
    lines.push('');
    const formatted = ctx.selectedResidues
      .map((r) => `${r.chainId}:${r.compId}${r.seqId} (${r.atomCount} atoms)`)
      .join(', ');
    lines.push(
      `### Currently selected residues (${ctx.totalSelectedAtoms} atoms selected${ctx.truncatedSelection ? ', showing first 32 residues' : ''}):`,
    );
    lines.push(`- ${formatted}`);
  }

  return lines.join('\n');
}
