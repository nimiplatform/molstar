# Mol* 3D Molecular Workbench

Mol* 3D Molecular Workbench adapted for Nimi Desktop and Hosted Web. Inspect proteins, nucleic acids, cryo-EM assemblies, small-molecule ligands, and AlphaFold predictions in Mol*'s GPU-accelerated WebGL viewport—paired with a live streaming Nimi AI Structural Biology & Chemistry Tutor and Nimi PC Saved Molecular Notes & Bookmarks.

## First steps

1. Open the app to land directly in the live Mol* 3D viewer—no sign-in or external network access is required to load bundled offline sample structures (**1CRN Crambin**, **1CBS CRABP-II + Retinoic Acid**, **AF-P04637 Human p53**, **1BNA B-DNA**), drag and drop local `.pdb`, `.cif`, `.bcif`, `.mol2`, or `.sdf` files, switch cartoon/surface/ball-and-stick representations, measure interatomic distances, inspect sequences, save reproducible state snapshots, or export screenshots.
2. Load any macromolecule using Mol*'s left-side **Home / Sample Structures (Offline)** or **Download Structure** controls, by dropping a structure file onto the canvas, or from the quick sample buttons in the **Nimi Workbench** drawer.
3. Click **AI Tutor** at the bottom-right to open the collapsible **Nimi AI Structural Tutor** drawer. It automatically reads live metadata from the loaded Mol* structure (PDB/AlphaFold ID, title, experimental method and resolution, polymer chains, non-polymer ligands, and currently selected residues) and streams grounded explanations for **Explain Structure**, **Ligand Interactions**, **Study Guide**, **Mutation Hypotheses**, or custom chemistry questions. Export any response as Markdown.
4. Switch to the **Saved Notes** tab in the Nimi drawer to bookmark PDB/AlphaFold structures and save molecular study notes to your Nimi PC, then reopen saved entries or reload bookmarked structures across sessions.

## Models and configuration

All AI model routing and credentials are managed by Nimi Center on your Nimi PC. This app never asks for or stores third-party provider API keys.

- **AI Structural Biology & Chemistry Tutor (`scientist`, required for AI features):** Powers live structure-aware explanations, ligand and active-site analysis, educational study guides, mutation hypotheses, and structural biology Q&A via streaming text generation.

## Data handling and storage

- **Guest preview mode (before connecting Nimi):** 3D visualization, local file parsing (`.pdb`, `.cif`, `.bcif`, `.mol2`, `.sdf`), measurements, screenshots, and guest scratchpad notes stay strictly inside your browser session (`localStorage`). Nothing is sent to your Nimi PC until you connect and save explicitly.
- **Nimi PC Saved Molecular Notes & Bookmarks (when connected):** Saving notes or structure bookmarks writes structured JSON into your Nimi PC Runtime managed storage (`molstar/v1/notes.json`), with explicit confirmation only after the write completes.
- **Local-draft isolation:** Browser-local notes and bookmarks are never silently merged into an authenticated Nimi PC account and never trigger forced import banners. Use **Save to Nimi PC** or **Load from Nimi PC** in the Saved Notes panel whenever you choose to persist or open notes on your Nimi PC.
- **Transient disconnect vs. sign-out:** A transient connection drop aborts any in-flight AI stream while preserving the active 3D viewport and working study notes. Explicit sign-out, revocation, or switching accounts aborts in-flight AI streams and clears previous-session tutor output and cached Nimi PC notes from memory.

## Known limitations

- **WebGL required:** Hardware-accelerated 3D molecular rendering requires a browser or desktop runtime with WebGL enabled.
- **Public repository downloads use direct network requests:** Fetching entries by PDB, PDBe, EMDB, or AlphaFold ID retrieves coordinate data directly from public structural biology archives (RCSB PDB, PDBe, EBI AlphaFold DB); local drag-and-drop files are parsed entirely locally in memory.
- **Local structure files are not uploaded to Nimi PC:** Bookmarks store PDB/AlphaFold identifiers, structure metadata summaries, and your Markdown study notes (within Nimi's 256 KiB single-document JSON limit). Re-drop local custom coordinate files when revisiting notes for unpublished local structures.
- **Separate Desktop and Web storage partitions:** Desktop (`managed-web`) and Hosted Web (`web`) maintain separate Nimi Runtime storage partitions. Export study notes as Markdown to share or archive outside Nimi.
- **Offline state:** If your Nimi PC disconnects mid-session, AI Tutor and Nimi PC Saved Notes actions report the disconnected state clearly without claiming a save succeeded; full 3D molecular viewing and local file loading remain available.

## Help and source

- Nimi adaptation repository: https://github.com/nimiplatform/molstar
- Issue tracker and support: https://github.com/nimiplatform/molstar/issues
- Upstream project (MIT): https://github.com/molstar/molstar
