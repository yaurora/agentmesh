# ADR-0010 — Run agents on each machine's own providers

**Accepted · 2026-12-16 · Design target, not implemented. Retires the optional LLM gateway wrap (FR-5.2) once delivered.**

## Context

The plugin can launch agents behind `agentmesh-node wrap --` so inference goes through the AgentMesh gateway with session tokens and trust-zone routing. Each provider needs its own integration: built-in Codex requires a [patched wrapper](../architecture/design.md#codex-gateway-routing), and wrapped Codex sessions returned an inference 401 before any tool call during the latest verification. Gateway metering is host-wide and cannot be attributed to an attempt without extra mapping. Meanwhile every Paseo host already has its providers installed and signed in, and the mesh carries tasks, not inference.

## Decision

Sessions run on the providers Paseo has on the executing machine, using that machine's own credentials. The plugin returns no launch wrap and offers no trust-zone or gateway settings. Provider keys, tokens and session bearers never cross the mesh.

Each machine declares its providers, their readiness, models and modes. The receiving machine re-checks at dispatch that the requested provider is installed, signed in and allowed for the team member. A failed check refuses the task with a diagnostic. It never substitutes another provider, model or machine outside the member's configured alternatives, and never falls back to local execution.

Usage and cost come from the executing machine's reports for each attempt. The requested provider and model are shown beside the ones that actually ran; anything unreported is labeled unknown.

## Consequences

- Launches no longer depend on per-provider gateway integration. The Codex routing patch is no longer required; the peer-binding patch still is.
- There is no network-level enforcement of on-device or offline routing. Restricting a project to particular providers or local models is a team-member setting enforced at admission.
- Gateway metering and per-route display are removed. Cost totals cover only what providers report.
- Existing wrap settings are ignored with a one-time notice and never fail a launch. The plugin no longer uses advertised inference services; the core discovery contract ([ADR-0004](0004-cross-platform-discovery.md)) is unchanged.
