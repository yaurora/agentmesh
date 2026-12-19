# Verify acceptance criteria with independent review and distributed QA

**Scope under [ADR-0013](../adr/0013-mesh-product-boundary.md).** Mesh runs supplied checks and reports evidence tied to the attempt and revision. The caller determines which requirements that evidence covers. The broader workflow below is retained for reference.

## Problem Statement

When an agent says sign-in is complete, I still need to know which revision it tested, whether token invalidation failed, who reviewed the change and whether anyone ran the mobile flow. A green run from yesterday can hide a regression introduced during integration. Repeated repair attempts can spend the budget without fixing the failure.

## Solution

Open **Evidence** on a planned run. Each acceptance criterion has a row. Its required reviews, tests, security checks and target environments have independent outcomes. Select a cell to inspect its producer, revision, freshness, findings and authorized artifacts. A missing mobile check stays visible even if every desktop test passed. A failed check can produce a bounded repair task and a fresh assessment.

## User Stories

1. As a product owner, I want each criterion linked to required checks, so that an omitted check cannot disappear behind a green summary.
2. As a developer, I want implementation claims separated from verified outcomes, so that I know what remains to prove.
3. As a lead, I want a reviewer who did not produce the change, so that self-review cannot satisfy independence.
4. As a maintainer, I want to require a different model for review, so that I can obtain a second perspective.
5. As a reviewer, I want to see the original requirement, exact candidate and scope of the change, so that my review is reproducible.
6. As a developer, I want findings tied to concrete evidence and a revision, so that I can reproduce and resolve them.
7. As a QA engineer, I want to distribute a test matrix across eligible machines, so that a missing platform stays visible.
8. As an operator, I want approved test environments with bounded resources, so that untrusted code cannot obtain deployment credentials.
9. As a security owner, I want mandatory dependency, secret and policy checks, so that a finding can stop delivery.
10. As a lead, I want artifacts tied to the executing host and candidate, so that a result from another branch cannot count.
11. As a developer, I want to distinguish a broken runner from a failing product, so that repairs address the right problem.
12. As a maintainer, I want retries and repair work limited in advance, so that a failing check cannot generate an unlimited loop.
13. As a reviewer, I want a changed candidate to invalidate old approvals, so that later edits cannot inherit my verdict.
14. As a mobile operator, I want to drill into the first blocker, so that I can act without reading an entire build log.
15. As a release owner, I want a reproducible decision for the combined revision, so that passing individual branches cannot bypass integration tests.
16. As an auditor, I want superseded results retained with their provenance, so that I can explain why a prior decision changed.

## Implementation Decisions

### What counts as proof

- The approved plan supplies a versioned verification policy. For each criterion specify required check IDs, enforcing producer identities or roles backed by policy, target environment dimensions, acceptable evidence kinds and any required human sign-off. Separate work required before integration from checks on the combined candidate. Distinguish implementation, independent review, automated checks and manual inspection. Missing required mappings block approval. Editing requirements or lowering a gate requires new operator review.
- Identify a candidate by a canonical digest over the plan revision, repository identities, immutable base and resulting commit or verified tree for each input, relevant dependency versions and verification policy. The integration candidate also records merge order and target base. Accept a candidate from an authorized host before automated integration is available. The host must verify the actual inputs. An uncommitted diff summary cannot identify a candidate. Make integration checks downstream of candidate construction to avoid a circular dependency.
- The core accepts a versioned result with run, task, attempt, criterion, check, matrix cell, candidate digest, verified producer, observed environment, execution ID, sequence, timing, outcome and bounded artifact references. Authenticate the sender and its authority for that check. Validate artifacts against the source, digest, allowed type, size and access policy. An agent's own statement stays **Claimed**. Only a trusted executor or authorized manual reviewer can supply the corresponding verdict.
- Keep **Untested**, **Running**, **Passed**, **Failed**, **Blocked** and **Stale** separate. Record infrastructure failures and unavailable runners as blocked with reasons. Skipped, expired, conflicting or unverifiable required evidence cannot pass. One required failure fails the criterion. Otherwise require every mandatory cell to pass and every blocking finding to be resolved. Show incomplete cells even on a failed row. Optional checks remain visible separately.
- Derive a versioned decision for the exact candidate from the current required results. Invalidate it when the candidate, required evidence, producer eligibility or policy changes. Preserve prior results as history. Accept only authorized current attempts and monotonic updates. Duplicate deliveries and results from superseded attempts cannot change the decision. Never turn a passed gate into permission to merge.

### Review, execution and repair

- Assign review using the approved placement rules and a read-only copy. Require an independently verified reviewer identity distinct from contributors. When policy requires different providers or models, compare confirmed execution identities with contributors. If the served model is unknown, model independence remains unverified. Reject self-approval and unauthorized verdicts.
- Record findings with stable ID, severity, criterion, candidate, affected location, observed behavior and reproduction evidence. An author may propose a fix. An authorized independent reviewer verifies resolution or records an evidence-backed dismissal. Preserve the original finding and disposition. A new revision still requires a current review.
- Expand the matrix into named cells for required OS, toolchain, browser, hardware or device combinations. Use declared check profiles from trusted project policy. A change cannot redefine the trusted check that evaluates itself. Verify the actual environment before accepting results. Require isolated runners when policy demands them. Keep privileged secrets and unrestricted network access out of untrusted test execution.
- Collect redacted test reports, build outputs, screenshots and security results under project retention rules. Render metadata in the team view and authorize each download independently. Treat logs and artifact content as data. Never expose raw secrets, executable attachments or private paths through notifications.
- On a reproducible product failure, propose a separate linked repair task on an isolated worktree. Automatic repair requires explicit prior authorization covering the task family, editable scope, maximum repair count, time and resource limits. Persist each charge before dispatch. Stop on exhausted limits, repeated identical failure without a changed candidate, ambiguous execution, unauthorized scope or a required human decision. No automatic weakening of tests, suppressions or policy. Runner failures request infrastructure review.
- Rerun the failed check first for fast feedback. Recompute all required gates for the revised candidate before delivery. A later green retry on an unchanged failing candidate cannot silently erase the failure. Require a recorded triage decision and trusted rerun. Recovery of an interrupted attempt remains governed by #19.

## Testing Decisions

Judge success by what the owner can verify and what the system refuses to advance. Use real policy evaluation, task records, subscriptions and temporary artifacts at the existing boundaries.

- **Seam 1.** Extend task, A2A artifact and restart tests with independent in-memory hosts. Supply duplicate and forged results, a mismatched commit, a missing platform, stale review, a failed security check and a corrupt artifact. Interrupt a repair after reservation and verify that the budget is charged once.
- **Seam 2.** Extend task and live client tests to navigate criterion to check to artifact, compare compact and wide views, verify screen-reader labels and reject a former reviewer's stale action after revocation.
- **Release evidence.** Test a sample change on distinct enrolled hosts with one deliberate regression and one unavailable environment. Repair the regression and demonstrate that the missing cell still blocks readiness. Preserve sanitized evidence of the final decision.

## Out of Scope

Replacing a CI provider, automatically dismissing findings, claiming coverage for untested devices, executing arbitrary log instructions, unlimited repair attempts and merging or deploying a candidate.

## Further Notes

This specification consumes the approved plan and placement decisions from the planning specification. Run progress, task completion and acceptance remain independent. A completed implementation task can still fail acceptance.

### Acceptance criteria

- [ ] A sign-in candidate with passing desktop checks, failed invalidation and untested mobile shows all three outcomes and cannot advance.
- [ ] Self-review, unknown required model identity, forged provenance and mismatched artifacts cannot satisfy a gate.
- [ ] A trusted check can be traced to its criterion, candidate and executing host. A changed candidate invalidates prior readiness.
- [ ] A runner outage triggers no code repair. A reproducible failure can consume only its approved allowance across restarts.
- [ ] A confirmed fix and every required fresh verdict yield one reproducible decision. A new blocking finding invalidates it.
- [ ] Authorized reviewers can inspect evidence in both layouts. Revoked access removes detail and disables further actions.
