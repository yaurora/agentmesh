# Pulse Mesh · Approved UI

[**pulse-mesh-final.pen**](pulse-mesh-final.pen) is the single source of truth for the Paseo UI. Open it in pen.dev with [discovery-pulse.glsl](discovery-pulse.glsl) in the same directory. The shader is part of the design. A screenshot cannot demonstrate its timing.

The approved canvas defines layout, navigation, controls and visual states. Names, sample data and reported outcomes are illustrative. [Module behavior](../specs/mesh-team-redesign.md#approved-interaction-design), [product requirements](../product/prd.md#fr-11--pulse-mesh) and [acceptance criteria](../specs/acceptance.md#pulse-mesh) define behavior, permissions and verification. Approval of this design does not establish runtime support or satisfy the live #55 gate.

| Frame group | Review path | Acceptance |
| --- | --- | --- |
| 01–04 | Overview → Teams → Machines → Settings | UI-01, UI-05–09 |
| Teams / 01–04 | Template, member library, live activity, task inspector. The org chart is the global Teams landing page. | UI-05–06 |
| Machines / 01–03 | Discovery, assignments, friendly names. The selected node appears on the global Machines page. | UI-07–08 |
| Mobile / 01–04 | Compact equivalents of the four global destinations | UI-01, UI-05–09 |

The canvas has 15 frames. Open tasks uses Paseo’s native workspace with a single Mesh tasks panel (UI-02). The three former Delivery frames are retired under [ADR-0013](../adr/0013-mesh-product-boundary.md).

Change the canonical canvas and affected contracts together. Review compact behavior for flows with desktop-only detail frames too. Keep implementation evidence separate from the design.

## Archive

The [original system](archive/01-original.pen) and [exploration canvas](archive/02-explorations.pen) are historical references only. They include superseded goal entry, workspace tab and navigation concepts. Do not use them as implementation targets.
