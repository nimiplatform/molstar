import type { NimiLocalAppTextMessage } from '@nimiplatform/sdk/app';
import {
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  NimiConnectionRequiredError,
  registerActiveNimiOperation,
  SCIENTIST_SLOT_ID,
} from './runtime.js';
import {
  type MolstarStructureContext,
  serializeStructureContextForPrompt,
} from './structure-context.js';

export type ScientistActionMode = 'explain' | 'ligands' | 'study-guide' | 'mutations' | 'ask';

export interface ScientistStreamOptions {
  readonly mode: ScientistActionMode;
  readonly prompt?: string;
  readonly context: MolstarStructureContext;
  readonly signal?: AbortSignal;
  readonly temperature?: number;
  readonly onDelta: (delta: string) => void;
}

export type ScientistStreamResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly finishReason: 'stop' | 'length' | 'tool-calls' | 'content-filter';
    }
  | {
      readonly ok: false;
      readonly blocked: true;
      readonly reason: string;
    }
  | {
      readonly ok: false;
      readonly cancelled: true;
      readonly partialText: string;
    };

const SCIENTIST_SYSTEM_PROMPT = [
  'You are the Mol* 3D Molecular Workbench AI Structural Biology & Chemistry Tutor.',
  'Ground every answer in the live Mol* structure metadata provided (entry/PDB/AlphaFold ID, title, experimental method and resolution, polymer chains, non-polymer ligands/cofactors, and any currently selected residues).',
  'Guidelines:',
  '- Be scientifically accurate, clear, and well-structured using concise Markdown headings and bullet points.',
  '- Distinguish directly observed metadata from broader biochemical knowledge. Never fabricate residue numbers, mutations, or ligands that are absent from the metadata unless clearly labeled as canonical reference context.',
  '- If an AlphaFold model (pLDDT) is loaded, remind the user to inspect pLDDT confidence regions and PAE where relevant.',
  '- When explaining structural features, mention practical ways the user can inspect them in Mol* (e.g., focusing ligands, enabling non-covalent interactions, switching between Cartoon, Molecular Surface, or Ball & Stick, or measuring distances).',
].join('\n');

const MODE_LABELS: Record<ScientistActionMode, string> = {
  explain: 'AI Structural Tutor (Explain Loaded Structure)',
  ligands: 'AI Structural Tutor (Ligand & Active Site Analysis)',
  'study-guide': 'AI Structural Tutor (Study Guide)',
  mutations: 'AI Structural Tutor (Mutation Hypotheses)',
  ask: 'AI Structural Tutor (Ask Question)',
};

const MODE_DEFAULT_PROMPTS: Record<Exclude<ScientistActionMode, 'ask'>, string> = {
  explain: [
    'Explain the currently loaded 3D molecular structure:',
    '1. Biological identity, quaternary architecture (chains/subunits), and experimental method or AlphaFold confidence notes.',
    '2. Key structural domains, folds, or functional regions.',
    '3. Role of any detected ligands, ions, or cofactors (or selected residues if any).',
    '4. Practical tips on what to highlight or inspect next in Mol*.',
  ].join('\n'),
  ligands: [
    'Analyze the ligands, cofactors, binding pockets, and active-site chemistry of the currently loaded structure:',
    '1. Identify each non-polymer ligand/cofactor/ion present (or discuss key binding/active sites if this is an apo structure).',
    '2. Explain the likely non-covalent interactions (hydrogen bonds, salt bridges, hydrophobic contacts, metal coordination, π-stacking) and chemical mechanism.',
    '3. If specific residues are currently selected in Mol*, explain their structural and chemical significance.',
  ].join('\n'),
  'study-guide': [
    'Create a concise educational Structural Biology Study Guide for the currently loaded molecule:',
    '1. Core takeaway & physiological significance.',
    '2. Structure–function checklist (5 key observations to verify in the 3D viewport).',
    '3. Key biochemical terms & mechanisms illustrated by this structure.',
    '4. 3 self-check study questions with brief answer keys.',
  ].join('\n'),
  mutations: [
    'Generate grounded structure-based mutation hypotheses for the currently loaded macromolecule (prioritizing any currently selected residues or ligand-contacting regions):',
    '1. Propose 3–5 concrete point mutations or perturbations (clearly separating known literature context from structural hypotheses).',
    '2. Predict expected biophysical effects on folding stability, catalytic mechanism, or ligand affinity.',
    '3. Suggest experimental or computational validations (e.g., thermal shift, ITC/SPR, kinetics, or structural comparison).',
  ].join('\n'),
};

export function buildScientistMessages(
  mode: ScientistActionMode,
  context: MolstarStructureContext,
  prompt?: string,
): NimiLocalAppTextMessage[] {
  const structureBlock = serializeStructureContextForPrompt(context);
  const trimmedPrompt = (prompt ?? '').trim();

  const instruction =
    mode === 'ask'
      ? trimmedPrompt || 'Explain the key structural biology features of this molecule.'
      : trimmedPrompt
        ? `${MODE_DEFAULT_PROMPTS[mode]}\n\nAdditional user focus: ${trimmedPrompt}`
        : MODE_DEFAULT_PROMPTS[mode];

  return [
    { role: 'system', text: SCIENTIST_SYSTEM_PROMPT },
    {
      role: 'user',
      text: `${structureBlock}\n\n---\n\n${instruction}`,
    },
  ];
}

export async function streamScientistTurn(options: ScientistStreamOptions): Promise<ScientistStreamResult> {
  const trimmedPrompt = (options.prompt ?? '').trim();
  if (options.mode === 'ask' && !trimmedPrompt) {
    throw new Error('Enter a structural biology or chemistry question first.');
  }

  const feature = MODE_LABELS[options.mode];
  const guard = await guardNimiRuntime({
    feature,
    action: 'ai',
    slotId: SCIENTIST_SLOT_ID,
  });

  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, blocked: true, reason: guard.reason };
    }
    throw new NimiConnectionRequiredError(guard, feature);
  }

  const scope = guard.scope;
  if (scope.signal.aborted || options.signal?.aborted) {
    return { ok: false, cancelled: true, partialText: '' };
  }

  const messages = buildScientistMessages(options.mode, options.context, trimmedPrompt);
  const temperature =
    typeof options.temperature === 'number' && Number.isFinite(options.temperature)
      ? Math.max(0, Math.min(2, options.temperature))
      : 0.3;

  let cancelled = false;
  let cancelStream: (() => Promise<void>) | null = null;
  const triggerCancel = () => {
    cancelled = true;
    void cancelStream?.().catch(() => undefined);
  };

  const unregister = registerActiveNimiOperation(triggerCancel);
  const onScopeAbort = () => triggerCancel();
  const onCallerAbort = () => triggerCancel();
  scope.signal.addEventListener('abort', onScopeAbort, { once: true });
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  let accumulated = '';
  let finishReason: 'stop' | 'length' | 'tool-calls' | 'content-filter' = 'stop';
  let sawTerminal = false;

  try {
    const stream = await scope.client.ai.text.streamTurn({
      selection: { slotId: SCIENTIST_SLOT_ID },
      messages,
      temperature,
    });
    cancelStream = () => stream.cancel();

    if (cancelled || scope.signal.aborted || options.signal?.aborted) {
      await stream.cancel().catch(() => undefined);
      return { ok: false, cancelled: true, partialText: accumulated };
    }

    for await (const event of stream) {
      if (cancelled || scope.signal.aborted || options.signal?.aborted) {
        await stream.cancel().catch(() => undefined);
        return { ok: false, cancelled: true, partialText: accumulated };
      }
      if (event.type === 'delta') {
        accumulated += event.text;
        options.onDelta(event.text);
      } else if (event.type === 'completed') {
        sawTerminal = true;
        finishReason = event.finishReason;
        break;
      } else if (event.type === 'failed') {
        sawTerminal = true;
        throw new Error(event.actionHint || `Nimi AI Structural Tutor failed (${event.reasonCode})`);
      }
    }

    if (cancelled) {
      return { ok: false, cancelled: true, partialText: accumulated };
    }
    if (!sawTerminal) {
      throw new Error('Nimi Runtime stream ended before completion.');
    }

    return {
      ok: true,
      text: accumulated,
      finishReason,
    };
  } catch (error) {
    if (cancelled || options.signal?.aborted || scope.signal.aborted) {
      return { ok: false, cancelled: true, partialText: accumulated };
    }
    throw error;
  } finally {
    unregister();
    scope.signal.removeEventListener('abort', onScopeAbort);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}

export function formatTutorMarkdownExport(params: {
  readonly title: string;
  readonly context: MolstarStructureContext;
  readonly body: string;
}): string {
  const primary = params.context.structures[0];
  const heading = params.title.trim() || (primary ? `${primary.entryId} — Structural Biology Notes` : 'Mol* AI Tutor Notes');
  const timestamp = new Date().toISOString();
  const headerLines = [`# ${heading}`, '', `_Exported from Mol* 3D Molecular Workbench on ${timestamp}_`];
  if (primary) {
    headerLines.push('', '## Structure Snapshot', '', serializeStructureContextForPrompt(params.context));
  }
  headerLines.push('', '## AI Structural Tutor Output', '', params.body.trim(), '');
  return headerLines.join('\n');
}
