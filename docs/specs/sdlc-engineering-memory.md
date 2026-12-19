# Reuse verified engineering knowledge and measure delivery outcomes

**Scope under [ADR-0013](../adr/0013-mesh-product-boundary.md).** Mesh retains authorized execution records and operational metrics. Project knowledge and SDLC interpretation belong outside Mesh. The broader workflow below is retained for reference.

## Problem Statement

My agents repeatedly rediscover the same constraints, fixes and test commands. I cannot tell whether a cheaper provider actually saved money once retries and rework are included. A successful agent response may have failed review, and copying whole transcripts between machines would expose private data. I need reusable knowledge with sources and engineering metrics I can independently check.

## Solution

Open **Knowledge** from a project or team run. Search for a verified decision, fix, regression test or recovery procedure. Inspect the original evidence, applicable revision and review date before attaching an excerpt to a task. Open **Outcomes** to see where work waited, how often verification passed on the first try and what accepted changes cost. Placement recommendations explain which comparable runs informed them and where evidence is missing.

## User Stories

1. As a developer, I want relevant project decisions during planning, so that I can avoid repeating a rejected approach.
2. As a maintainer, I want a proposed lesson linked to a verified fix and test, so that I can check its accuracy before reuse.
3. As a reviewer, I want findings linked to their confirmed resolution, so that dismissed suggestions are not presented as proven defects.
4. As an operator, I want recovery guidance tied to the environment where it succeeded, so that incompatible instructions stay visible as such.
5. As a project owner, I want to approve, correct, supersede and expire knowledge, so that old advice cannot silently outlive a design change.
6. As a contributor, I want to see the source and exact excerpt shared with a worker, so that I can judge what leaves the project.
7. As a security owner, I want revocation applied to search, summaries and exports, so that a cached result cannot disclose a restricted project.
8. As a lead, I want issue-to-review time and dependency waits, so that I can locate delivery bottlenecks.
9. As a QA engineer, I want first-pass acceptance and post-release defects, so that faster delivery cannot hide lower quality.
10. As a lead, I want rework and interventions distinguished from planned approvals, so that I can see where autonomy needs improvement.
11. As an operator, I want reconnects distinguished from successful recovery attempts, so that I can evaluate checkpoint usefulness.
12. As a budget owner, I want costs for failed, repaired and accepted work included, so that I can compare full delivery costs.
13. As a developer, I want requested and served models distinguished, so that routing decisions use the model that actually handled the task.
14. As a lead, I want comparisons limited to similar tasks and environments, so that a provider handling difficult work is evaluated fairly.
15. As a maintainer, I want sample sizes and missing data visible, so that sparse evidence cannot become a confident recommendation.
16. As a team member, I want to inspect the runs underlying an aggregate, so that I can challenge a misleading conclusion.
17. As a project owner, I want lessons from production incidents linked to new criteria, so that the team can prevent recurrence.

## Implementation Decisions

### Curate and retrieve knowledge

- A completed review, recovery, accepted change or incident may create a **proposed** entry. Store a stable ID, version, kind, concise claim, applicable project and revision range, environment constraints, source references and digests, verification outcome, author, reviewer, review date, expiry and access policy. Keep project decisions, observed results and suggestions distinct. Link to authoritative ADRs without altering them.
- Require an authorized maintainer to verify the supporting sources and approve reuse. Show contradictions and stale sources. A superseded, revoked, expired or unverifiable entry drops out of automatic recommendations immediately. Preserve revision history under retention policy. Delete private content when required and keep only permitted audit facts.
- Keep the source of truth on the owning host in private, versioned storage. Search within the authorized project by task type, affected contract, environment and verified revision. Filter by current access before producing snippets, counts or rankings. Recheck source and recipient access at attachment and retrieval. A search result grants no export permission. Default to local use.
- Preview the exact bounded excerpt, destination and source references. Share only approved material with an explicitly authorized task. Never carry over prompts, raw chats, private reasoning, credentials, customer payloads, prior grants or executable instructions. A lesson cannot modify policy, invoke tools, override current requirements or authorize a recovery. Withdraw revoked material from active projections and deny subsequent fetches. Do not promise recall of content already delivered.
- The host-agnostic core validates provenance, access, aggregation and placement inputs. Host capabilities supply verified source and usage facts. Paseo exposes search, review, task attachment and a drill-down from each metric. Use authorized subscriptions and clear cached views on host or project changes.

### Define outcomes before comparing agents

Use the approved objective’s stable change ID as the unit of delivery. A change counts as accepted once all its required integrated candidates pass the current acceptance policy. Keep merge and release outcomes separate. Link split pull requests, repairs, incidents and attempts back to that ID. A distinct corrective objective references its predecessor. Select cohorts by the time of the event being measured, disclose that event and use a consistent reporting timezone. Count each logical task once unless a metric explicitly measures attempts. Deduplicate source events by verified identity and sequence. Corrections supersede old observations without creating extra successes.

| Measure | Definition |
| --- | --- |
| Issue-to-reviewed-PR time | From the source issue's recorded creation to the first point all required pull requests have a qualifying review on their current revisions. Report cohort median and open work separately. For objectives without an issue, label time from plan approval separately. |
| Dependency wait | Per logical task, union the intervals awaiting an unmet prerequisite while otherwise eligible. Report total task time and elapsed run time separately to avoid adding parallel waits to wall time. |
| First-pass acceptance | Changes passing all required gates on their first assessed integrated candidate without repair divided by changes with a completed first assessment. Report incomplete assessments separately. |
| Escaped defects | Distinct confirmed defects linked to delivered changes within a declared observation window per released change with a complete window. Show unresolved investigations separately. |
| Human interventions | Distinct unplanned corrective actions linked to completed logical tasks per completed logical task. Break out required approvals and denied requests separately. |
| Recovery success | Interrupted tasks reaching verified completion through a confirmed replacement or resumed attempt divided by interrupted tasks with a settled recovery attempt. Report reconnects, pending cases and blocked recovery separately. |
| Cost per accepted change | Total attributable cost of the selected closed change cohort, including unsuccessful work, reviews, repairs and retries, divided by distinct accepted changes in that cohort. Show currency, coverage and unallocated costs separately. |
| Rework | Integrated changes requiring corrective work after first integration divided by assessed integrated changes. Count a change once even with multiple repairs. |
| Requirements with evidence | Required items with every mandatory criterion currently verified divided by required items in the selected plan revision. A revision change recomputes coverage. |

- Expose project, date range, inclusion rule, measurement window, numerator, denominator, units, omitted records and data freshness. Use the same authorized cohort for both sides of a ratio. Display unavailable for an empty denominator. Show pending outcomes separately. Do not rank incomplete cohorts or infer missing time from unrelated host clocks.
- Record model usage only when an authorized source binds the request or session to the attempt. Keep provider, served model, requested model, remapping, token counts, source, price version and currency distinct. Deduplicate usage receipts. Separate billed, estimated and unknown spend. Never attribute a host total to individual agents or combine currencies without an approved conversion basis.
- After hard placement filters, compare eligible choices within the same task class, project constraints, environment and time window. Show completion quality, cost, wait, rework, sample size and exclusions together. Require a declared minimum sample and comparable coverage before recommending from history. Otherwise show insufficient evidence. Explain the recommendation and require normal plan approval. No historical score can relax residency, isolation, independence or budget requirements.

## Testing Decisions

Use observable outcomes at the established boundaries. Verify calculations against small hand-computable histories and inspect the evidence a user can actually retrieve.

- **Seam 1.** Extend real store and task scenarios with an approved decision, a superseding change, conflicting sources and revoked project access. Supply two simultaneous sessions, a remapped model, duplicate usage, one failed change and one accepted change costing three and seven units respectively. With complete attribution the cost per accepted change is ten units. An unbound host charge stays unallocated.
- **Seam 2.** Extend subscription and client tests for project changes, inaccessible drill-downs, expired entries, excerpt preview, zero denominators, incomplete windows and unavailable provider comparisons. Verify compact navigation, accessible text and consistent filters across views.
- **Release evidence.** Reconstruct a small authorized cohort from its source records after restart. Compare displayed totals and exclusions with a manual calculation. Revoke one project and confirm its text, counts and ranking contributions disappear for the affected viewer.

## Out of Scope

A global knowledge pool, copying private sessions, automatic rewriting of ADRs, training models on project data, individual employee rankings, autonomous policy changes and claims that a correlation proves causation.

## Further Notes

This workflow consumes project, plan, verification, delivery and incident records. Collect the necessary stable identities and outcome timestamps at their source. Projects with no deployment integration can still use approved knowledge and applicable metrics. Release-dependent metrics stay unavailable.

### Acceptance criteria

- [ ] An operator can trace an approved lesson to the original evidence and attach only the reviewed excerpt within project policy.
- [ ] Unverified, expired, superseded and revoked material cannot influence an eligible recommendation. Unauthorized queries reveal no hidden counts.
- [ ] All nine measures expose their population, missing data and underlying authorized records. Duplicate events and restarts preserve totals.
- [ ] A failed change contributes cost without increasing accepted count. Concurrent sessions cannot receive each other's charges.
- [ ] An empty sample, missing attribution or incomplete observation window cannot appear as perfect quality or zero spend.
- [ ] A recommendation explains comparable outcomes and never selects a disallowed worker. Applying it requires the ordinary approved plan.
