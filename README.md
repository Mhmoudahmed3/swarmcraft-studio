<div align="center">

<img src="media/logo.png" alt="Swarmcraft Studio Logo" width="140" />

# Swarmcraft Studio

**Visual multi-agent topology studio, real-time execution visualizer, and two-way skill/MCP governance editor for Antigravity IDE & VS Code workspaces.**

![Version](https://img.shields.io/badge/version-0.2.5-blue)
![VS Code Engine](https://img.shields.io/badge/VS%20Code-%5E1.90.0-007ACC)
![License](https://img.shields.io/badge/license-MIT-green)
![Offline First](https://img.shields.io/badge/CSP-Offline--First-14b8a6)

<br />

![Swarmcraft Studio Workspace Overview](media/screenshot-studio.jpg)

</div>

---

## Overview

**Swarmcraft Studio** turns flat `.antigravity/agents/*.md` files into an interactive, ComfyUI-inspired multi-agent architecture canvas. Design hierarchical swarms, wire peer collaborations and bounded QA feedback loops, inspect token budgets and `rules.md` guardrails, simulate prompt routing offline, and watch live subagent executions animate across your graph in real time.

---

## Quick Start

1. **Open the Studio:** Click the **Swarmcraft Studio** icon in the Activity Bar and select **Open Swarmcraft Studio** (or run `Swarmcraft Studio: Open Studio` from the Command Palette).
2. **Bootstrap or Load Your Team:** On an empty workspace, pick a **Starter Template** (*Maker-Checker*, *Departmental Swarm*, or *Full-Stack Feature Team*), generate an agent or full squad from a natural-language prompt, or click **Import Agents Folder...**.
3. **Wire, Inspect & Run:** Drag from any card's **Output (`Delegates To`)** or side **Peer / Review** sockets to connect agents across 7 relationship types, inspect token weights and `rules.md` alignment, test routing with **▶ Simulate Prompt**, and monitor live runs with **Live: On**.

---

## Visual Highlights

<table>
  <tr>
    <td width="50%" align="center">
      <img src="media/screenshot-topology.png" alt="Departmental Topology and Group Frames" />
      <br />
      <sub><b>Departmental Group Frames &amp; Color-Coded Wiring</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="media/screenshot-live-trace.jpg" alt="Real-Time Live Execution Trace" />
      <br />
      <sub><b>Real-Time Live Execution Trace &amp; Step Badges</b></sub>
    </td>
  </tr>
</table>

---

## Key Capabilities

### 1. Interactive Agent Topology Canvas
- **Dotted-Grid Hierarchy Graph:** Automatically scans and renders agent `.md` files from `.antigravity/agents/`, `.agents/agents/`, and `.agent/agents/` using an offline Cytoscape + Dagre layout engine.
- **ComfyUI-Style Group Frames (`.antigravity/studio-layout.json`):** Create group frames from the canvas context menu, double-click titles to rename inline, tint across 5 color swatches, resize from corners, fit-to-enclosed-nodes, and drag headers to move enclosed agents together (`Shift+Drag` moves only the frame) with full persistence across restarts.
- **Role, Model & Context Weight Cards:**
  - Role badges: `ORCHESTRATOR` (amber), `WORKER` (blue), and `AUDITOR` (purple).
  - Double-click any agent name on its card or in **Agent Details** to rename it everywhere (updates filename, frontmatter `name`, and all sibling references).
  - Per-card pills for **Model** preset, **Estimated Context Weight** (`~X.Xk tok` in green `<4k`, amber `4k–12k`, red `>12k`), `Subagents`, `Skills`, and `MCPs`.
  - **Orphan & Missing-Skill Diagnostics:** Flags disconnected `worker`/`auditor` nodes with `⚠ Unlinked`, highlights missing skill paths, and provides one-click `swarmcraftStudio.fixAllMissingSkills`.
- **Search, Filter, Delete & 3-Step Undo:** Floating search/filter bar (`/` or `Ctrl+F`) filters by name, skill, model, or role; `Delete`/`Backspace` removes selected nodes/edges with reference cleanup; `Ctrl/Cmd+Z` undoes up to 3 operations atomically.

### 2. Socket Ports & 7 Canonical Edge Relationship Types
Every agent card exposes top/bottom hierarchy sockets (`Supervised By` / `Delegates To`) and left/right **Peer / Review** sockets (plus **Connect Agents** mode via `Space`):

| # | Relationship Type | Frontmatter / Trigger | Visual Style | Semantics |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Hierarchy Delegation** | `delegates_to` / `supervised_by` | Solid gray, top-down | Assigns task authority from an `ORCHESTRATOR` to a subagent (DAG-validated, optional routing conditions). |
| 2 | **Peer Co-Worker Sync** | `collaborates_with` | Double-headed dashed teal | Symmetric bidirectional link between peers; auto-synced in both agents' YAML. |
| 3 | **Pipeline Stage Handoff** | `feedback_loops` (`code_context_ready`, `requirements_ready`, `decision_ready`, `plan_ready`) | Dashed amber | Passes structured intermediate artifacts forward along a pipeline. |
| 4 | **Submit Work to QA** | `feedback_loops` (`implementation_ready`) | Dashed blue | Submits completed work from a `WORKER` to an `AUDITOR`. |
| 5 | **QA Sign-Off / Delivery** | `feedback_loops` (`audit_passed`) | Dashed green | Signals verification passed and triggers post-audit delivery steps. |
| 6 | **Bounded Fix Loop** | `feedback_loops` (`test_fail`, `review_reject`) | Dashed rose (red if unbounded) | Routes failed audits back to the responsible `WORKER`, bounded by `max_retries` (default `3`). |
| 7 | **Max-Retries Escalation** | `feedback_loops` (`max_retries_exceeded` / `on_max_retries: escalate_to_supervisor`) | Dashed purple | Escalates to the parent `ORCHESTRATOR` when `max_retries` is exhausted. |

- **Smart Cycle Guard:** Blocks self-loops and circular `delegates_to` chains while permitting bounded review cycles in `feedback_loops` (flagging `⚠ Unbounded` if `max_retries` is missing).

### 3. Real-Time Live Execution Viewer (`Live: On`)
- **Incremental Trace Watchers:** Tails `.antigravity/live-trace.jsonl` via byte offsets for instant streaming, with a fallback watcher for `.antigravity/logs/*.jsonl` and IDE session logs.
- **Animated Graph States:** Pulses active nodes and incoming SVG wires for `running`, `peer_sync`, `test_fail`, and `verified`/`completed` states with numbered step badges (`1`, `2`, `3`...) and a collapsible bottom **Live Execution Trace** strip.
- **One-Click `rules.md` Integration:** Adds live trace logging instructions to `.antigravity/rules.md` directly from the Guardrails panel.

### 4. Agent Details Inspector, AI Refine & Skill Optimizer
- **Model & Thinking Effort Menu:** Select cloud presets (`Auto`, `Gemini 4 Hydrogen`, `Gemini 4 Carbon`, `Gemini 4 Neon`, `Gemini 3.8 Flash`, `Claude Opus 5.5`, `Claude Sonnet 5.5`, `DeepSeek V4.1 Flash`, or custom IDs) with **Thinking Effort** levels (`Auto`, `Low`, `Medium`, `High`, `Extra High`).
- **Skills & `🔍 Auto-Search Best Skills`:** Attach workspace or global Computer skills (`~/.agents/skills`, `~/.gemini/antigravity/skills`), clone Computer skills into `.agents/skills/`, or run AI-assisted skill comparison (*replace* vs. *keep both*).
- **MCP Health & Rules Alignment:** Toggle workspace/global MCP servers, run live **Test MCPs** probes, cite `.antigravity/rules.md` rules per agent, and edit raw `.md` files with `Ctrl+S`.
- **AI-First `✨ Refine` & `✨ Refine Team`:** Audits the entire topology with deep architectural reasoning (preferring high-reasoning models when available), wires all 7 canonical relationship types (including stage handoffs `*_ready`, `implementation_ready`, `audit_passed`, bounded fix loops, and `max_retries_exceeded` escalation), optimizes `thinking_level` (`auto`–`xhigh`) per agent complexity, detects workspace tech stack (`package.json`, `pubspec.yaml`, `pyproject.toml`, `go.mod`, `Cargo.toml`), prunes mismatched skills, compresses bloated skills (`>2.5k tok`), and presents a categorized diff review modal with atomic multi-file Undo.
- **Guardrails Matrix:** Audits write-capable or destructive-MCP agents lacking an `AUDITOR` gate, unbounded feedback loops, and missing `live-trace.jsonl` rules.

### 5. Universal Dry-Run Prompt Simulator & Export
- **▶ Simulate Prompt:** Topology-agnostic TF-IDF routing simulator with subtree roll-ups, causal `Design -> Build -> Peer Sync -> QA` ordering, and **Simulate Test Failure (1×)** retry walkthroughs.
- **Export:** Export diagrams to `PNG`, dark-slate `SVG Vector`, or `Mermaid .mmd`.
- **Offline-First Strict CSP:** Cytoscape (`3.30.0`), Dagre (`0.8.5`), and `cytoscape-dagre` (`2.5.0`) are bundled locally under `media/vendor/` with zero external network scripts.

---

## YAML Frontmatter Schema Reference

Agent `.md` files pair YAML frontmatter with a Markdown system prompt body (prose-only Markdown is also supported):

```yaml
---
name: Quality Auditor
role: auditor # orchestrator | worker | auditor
description: Verifies builds against workspace rules and routes failed checks back to builders.
model: gemini-4-hydrogen # auto | gemini-4-hydrogen | gemini-4-carbon | gemini-4-neon | gemini-3.8-flash | claude-opus-5.5 | claude-sonnet-5.5 | deepseek-v4.1-flash | <custom>
thinking_level: medium # auto | low | medium | high | xhigh (optional)
supervised_by: lead-architect # parent agent id or null
delegates_to:
  - backend-worker
  - target: security-auditor
    condition: "on: auth or payment changes"
collaborates_with:
  - ui-designer
feedback_loops:
  - target: builder-worker
    trigger: test_fail
    action: revise_and_resubmit
    max_retries: 3
    on_max_retries: escalate_to_supervisor # escalate_to_supervisor | halt
skills:
  - .agents/skills/backend-patterns/SKILL.md
  - ~/.agents/skills/security-audit/SKILL.md
mcp_servers:
  - postgres
  - github
---

# Quality Auditor
Verify builds against `.antigravity/rules.md` and return failures to `builder-worker` up to 3 attempts before escalating.
```

| Field | Type | Description |
| :--- | :--- | :--- |
| `name` | `string` | Human-readable display title shown on the topology card. |
| `role` | `'orchestrator' \| 'worker' \| 'auditor'` | Determines card badge color and guardrails classification. |
| `description` | `string` (optional) | Short role summary displayed in Agent Details and tooltips. |
| `model` | `string` (optional) | Model preset or custom model identifier (defaults to `auto`). |
| `thinking_level` | `string` (optional) | Thinking effort (`auto`, `low`, `medium`, `high`, `xhigh`). |
| `supervised_by` | `string \| null` | Upstream parent agent ID (`supervisedBy` also accepted). |
| `delegates_to` | `Array<string \| { target, condition? }>` | Downstream subordinate IDs with optional routing conditions. |
| `collaborates_with` | `string[]` (optional) | Symmetric peer agent IDs; kept synced across both files. |
| `feedback_loops` | `Array<{ target, trigger, action?, max_retries?, on_max_retries? }>` | Bounded review/retry or stage-handoff edges (`max_retries`: `1..10`). |
| `skills` | `string[]` | Workspace-relative or `~/...` Computer skill file paths. |
| `mcp_servers` | `string[]` | Enabled MCP server IDs (`mcpServers` also accepted). |

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Arrow Keys` | Traverse parent / child / sibling agent nodes |
| `Enter` | Focus Agent Code editor |
| `Space` | Toggle Connect Agents wiring mode |
| `N` | Open New Agent modal |
| `F` | Fit topology view |
| `/` | Focus canvas search bar |
| `Del` / `Backspace` | Delete selected agent, disconnect edge, or delete Group Frame |
| `Ctrl/Cmd + Z` | Undo last step (up to 3 steps) |
| `Ctrl/Cmd + S` | Save Agent Code (`.md`) |
| `?` | Toggle Keyboard Shortcuts & Edge Legend overlay |
| `Esc` | Cancel wiring / close open modal |

---

## Commands

| Command ID | Title | Description |
| :--- | :--- | :--- |
| `swarmcraftStudio.open` | `Swarmcraft Studio: Open Studio` | Opens or reveals the topology studio panel |
| `swarmcraftStudio.refresh` | `Swarmcraft Studio: Refresh Topology` | Rescans workspace and global skills/MCPs |
| `swarmcraftStudio.createAgent` | `Swarmcraft Studio: New Agent` | Launches the quick-pick agent creation wizard |
| `swarmcraftStudio.fixAllMissingSkills` | `Swarmcraft Studio: Fix All Missing Skills` | Batch-scaffolds missing workspace `SKILL.md` files |

---

## Extension Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `swarmcraftStudio.defaultLayout` | `"TB"` | Default hierarchy layout direction (`"TB"` Top-Bottom or `"LR"` Left-Right) |
| `swarmcraftStudio.agentsDirectory` | `".antigravity/agents"` | Preferred workspace-relative directory for agent `.md` files |
| `swarmcraftStudio.skillsDirectory` | `".agents/skills"` | Preferred workspace-relative directory for scoped skills |
| `swarmcraftStudio.liveViewerEnabled` | `true` | Enable the Real-Time Live Execution Viewer by default |

---

## Development & Packaging

```bash
npm install
npm run compile
npm test
npx @vscode/vsce package --allow-missing-repository
```

## License

[MIT](package.json)
