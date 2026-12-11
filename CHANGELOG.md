# Changelog

All notable changes to **Swarmcraft Studio** are documented in this file.

## [0.2.5] - 2026-12-09

### Added
- **Data Model & Graph Integrity:**
  - Frontmatter `model:` field (`auto`, `gemini-4-hydrogen`, `gemini-3.8-flash`, `deepseek-v4.1-flash`, `claude-sonnet`, or custom) and conditional `delegates_to` routing objects (`{ target, condition }`), supported in both YAML and prose parser/writer paths.
  - Persistent canvas layout & Group Frames saved in `.antigravity/studio-layout.json`.
  - Per-agent token-load calculator (`calculateTokenEstimate`) with green (`<4k`), amber (`4k–12k`), and red (`>12k`) context-weight tiers.
  - Pre-write DFS/BFS cycle guard (`wouldCreateCycle` / `CycleDetectionError`) preventing self-loops, 2-node loops, and multi-hop cycles.
  - Disconnected `worker`/`auditor` orphan detection (`⚠ Unlinked`) and batch `swarmcraftStudio.fixAllMissingSkills` command (`Fix All Missing`).
- **Canvas & Visual Upgrades:**
  - ComfyUI-style visual Group Frames (`+ Add Group`) with 5 color swatches, inline title renaming, resize handles, fit-to-nodes, and synchronized node group dragging.
  - Card badges for model preset, token weight tier, orphan warning, and node hover tooltip.
  - Conditional wire label pills (`+ condition` / `Cond: ...`) with quick preset popover, right-click canvas context menu, floating search/role filter bar (`Ctrl+F`), Export menu (`PNG`, `SVG Vector`, `Mermaid .mmd`), and keyboard shortcuts modal (`?`).
- **Inspector, Governance & Diagnostics:**
  - Model selector pills and custom model override inside the Identity section.
  - One-click **Clone to Workspace** for Computer skills (`~/.agents/skills`, etc.), localizing them into `.agents/skills/` and rebinding references.
  - **✨ Refine / Optimize Prompt with AI** via Antigravity Gemini paired with native side-by-side `vscode.diff` review (`antigravity-refine:` virtual document provider).
  - Live **Test MCPs** health probe checking stdio binaries/scripts/environment variables and HTTP/SSE server endpoints.
  - Interactive `.antigravity/rules.md` rule alignment chips (`referenced` / `overridden`) and cross-agent **Permissions & Guardrails Matrix** modal.
- **Runtime Pulse, Dry-Run Simulator & Onboarding:**
  - Incremental `.antigravity/logs/*.jsonl` watcher lighting up active agent cards and incoming `Supervisor → Subordinate` wires in real time.
  - Collapsible **▶ Simulate Prompt** dry-run drawer evaluating offline TF-IDF routing and conditional edges with animated step badges (`1`, `2`, `3`).
  - Upgraded empty state with 3 one-click starter templates (*Maker-Checker*, *Departmental Swarm*, *Full-Stack Feature Team*), inline Gemini prompt, and **Import Agents Folder...**.
- **Documentation & Tests:**
  - Added `media/demo-preview.png` banner, 3-step Quick Start Guide, and YAML Frontmatter Schema Reference to `README.md`.
  - Expanded automated unit tests for cycle detection, token-load tiers, conditional edges, layout persistence, orphans/batch-fix/clone, guardrails matrix, MCP health probing, pulse watcher, prompt simulator, and templates.

## [0.2.2] - Earlier

- Initial release with Cytoscape + Dagre topology canvas, ComfyUI-style input/output socket wiring, Antigravity Gemini agent generator, dual-convention YAML/prose parser, workspace & global Computer skill/MCP integration, and strict offline CSP.
