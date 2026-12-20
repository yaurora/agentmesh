# ADR-0010 — Run agents on each machine's own providers

**Accepted · 2026-12-16 · Gateway wrap removed 2026-12-17. Retires FR-5.2.**

## Context

The plugin can launch agents behind `agentmesh-node wrap --` so inference goes through the AgentMesh gateway with session tokens and trust-zone routing. Each provider needs its own integration: built-in Codex required a patched wrapper, and wrapped Codex sessions returned an inference 401 before any tool call during the latest verification. Gateway metering is host-wide and cannot be attributed to an attempt without extra mapping. Meanwhile every Paseo host already has its providers installed and signed in, and the mesh carries tasks, not inference.

## Decision

Sessions run on the providers Paseo has on the executing machine, using that machine's own credentials. The plugin returns no launch wrap and offers no trust-zone or gateway settings. Provider keys, tokens and session bearers never cross the mesh.

Each machine declares its providers, their readiness, models and modes. The receiving machine re-checks at dispatch that the requested provider is installed, signed in and allowed for the team member. A failed check refuses the task with a diagnostic. It never substitutes another provider, model or machine outside the member's configured alternatives, and never falls back to local execution.

Usage and cost come from the executing machine's reports for each attempt. The requested provider and model are shown beside the ones that actually ran; anything unreported is labeled unknown.

### Unattended dispatch · accepted design target

An owner cannot answer concurrent tool prompts across machines. Before placement and again at launch or resume, require a verified non-interactive mode within the project grant, receiver policy and any member constraints. An interactive-only or unknown executor is ineligible. If none qualifies, block that task and explain the constraint. Refuse unexpected prompts without leaving a pending human tool request. This does not grant unrestricted access or replace approval for protected external effects.

**Implementation note.** In the Paseo adapter a signed-in executor qualifies only when its mode list identifies a reviewed automatic mode. A pinned provider cannot be replaced with a different executor. Automatic selection without a pin treats the legacy default as a preference among signed-in providers on that worker. It skips providers without a reviewed mode or a usable default model, records selection of a different provider, and never sends the task to another machine. Saved legacy settings are read for compatibility. Ordinary Mesh launches deny unmatched tools even when the former configuration says to ask. Legacy-only Full Access still requires a separately authorized pair, matching project and explicit mode availability. The member library stores provider choices independently of machine permissions.

## Consequences

- Launches no longer depend on per-provider gateway integration. The Codex routing patch is removed; the peer-binding patch is still required.
- There is no network-level enforcement of on-device or offline routing. Restricting a project to particular providers or local models is a team-member setting enforced at admission.
- Gateway metering and per-route display are removed. Cost totals cover only what providers report.
- A settings migration (version 2) drops the saved wrap toggle, and saved task records drop their gateway flag on load. Neither can fail a launch. The plugin no longer uses advertised inference services; the core discovery contract ([ADR-0004](0004-cross-platform-discovery.md)) is unchanged.
