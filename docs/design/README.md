# Pulse Mesh · Approved UI

[**pulse-mesh-final.pen**](pulse-mesh-final.pen) is the single source of truth for the Paseo UI. Open it in pen.dev with [discovery-pulse.glsl](discovery-pulse.glsl) in the same directory. The shader is part of the design. A screenshot cannot demonstrate its timing.

**Scope amendment · 2026-12-22.** [ADR-0017](../adr/0017-mesh-only-plugin.md) retires the Teams and Overview destinations. Machines is the entry point in both layouts. Keep the original canvas as the reference for applicable machine, layout and settings interactions. The retired frames are historical. The revised Native navigation and route inspector still require visual sign-off. The overview frames document the previous layout.

The approved canvas defines layout, navigation, controls and visual states. Names, sample data and reported outcomes are illustrative. [Module behavior](../specs/mesh-team-redesign.md#approved-interaction-design), [product requirements](../product/prd.md#fr-11--pulse-mesh) and [acceptance criteria](../specs/acceptance.md#pulse-mesh) define behavior, permissions and verification. Approval of this design does not establish runtime support or satisfy the live #55 gate.

| Frame group | Review path | Acceptance |
| --- | --- | --- |
| 01–04 | Machines → Settings in Native. Optional execution adds Tasks after Machines. | UI-01, UI-05–09 |
| Projects / 01–03 | Project overview, Add project and Machine access under Tasks for the optional execution network. Only the project edits repository and execution grants. | UI-01, TM-06 |
| Teams / 01–04 | Archived under ADR-0017. Inspect machines and authorized task attempts in the relevant view. | Historical |
| Machines / 01–03 | Discovery, executor readiness, skills and friendly names. Linked projects open the project for access changes. The selected node appears on the global Machines page. | UI-07–08 |
| Mobile / 01–04 | Compact equivalents of the applicable destinations | UI-01, UI-05–09 |
| Mobile / Projects | Project overview, Add project and Machine access with separate read and run controls. | UI-01, TM-06 |

The canvas has 21 frames. Open tasks uses Paseo’s native workspace with a single Mesh tasks panel (UI-02). The three former Delivery frames are retired under [ADR-0013](../adr/0013-mesh-product-boundary.md).

**Project access revision (design target).** New bindings grant no access. The task inspector shows why an unattended attempt is blocked. Settings contains Notifications, Advanced and About Agent Mesh. These screens do not establish support in a released build.

Change the canonical canvas and affected contracts together. Review compact behavior for flows with desktop-only detail frames too. Keep implementation evidence separate from the design.

## Archive

The [original system](archive/01-original.pen) and [exploration canvas](archive/02-explorations.pen) are historical references only. They include superseded goal entry, workspace tab and navigation concepts. Do not use them as implementation targets.
