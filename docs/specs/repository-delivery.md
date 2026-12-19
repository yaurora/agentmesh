# Repository delivery in Paseo Explorer

**Scope · 2026-12-19.** Under [ADR-0013](../adr/0013-mesh-product-boundary.md), the milestones, source mapping, drafting and review flows below document the existing plugin. Preserve their safeguards and regression checks without expanding them. SpecWeft owns future SDLC semantics. Mesh owns authorized dispatch, task inspection, recovery and the return of results. The team requirement below applies only to the existing specialist workflow.

**Existing design.** [Delivery / 01–03](../design/README.md) cover matching, drafting and review. See [UI-02–04](acceptance.md#pulse-mesh) for acceptance. This specification concerns repository deliverables. Runtime checkpoints still follow the [recovery contract](interrupted-task-recovery.md).

## User stories

1. As a maintainer, I want to see the repository’s milestones beside the file I am reading so I can understand delivery without leaving my workspace.
2. As a project owner, I want to map existing files and sections to the project standard so a combined document can cover multiple milestones without duplication.
3. As a reviewer, I want file presence, approval and test results shown separately so an old result cannot certify a changed revision.
4. As a lead, I want a team to draft only the missing deliverables I select so I can standardize an existing repository without overwriting its work.
5. As a contributor, I want to follow a draft to its owner, machine, diff and native chat so I can review changes in context.
6. As a maintainer, I want a repository-specific standard so the team can assess each deliverable against the right criteria.
7. As a reviewer, I want to see which requirements, code and tests disagree and which downstream decisions need review.
8. As a lead, I want qualified specialists to propose coordinated changes without overwriting the evidence I am reviewing.

## Panel and scope

Register **Delivery** in the workspace Explorer alongside Files and Changes. Leave the main workspace available for the document, diff, terminal or existing Paseo conversation. The global Overview links into this same project context. No second project catalog, chat composer, main Delivery tab or goal-entry prerequisite.

Resolve the active workspace to its authorized repository and revision. Show the scanned revision and freshness. Worktrees of the same project share its standard but observations refer to the inspected revision. Changing repository or revision must not carry over a prior selection, scan or verdict as current. An unresolved binding, access denial or failed scan cannot imply an empty repository, authorize a draft or reveal protected content.

## Match and monitor

- Use the project standard. The reference set covers business requirements (BRD), product requirements (PRD), high-level design (HLD), architecture, feature specs and automated tests. Projects can differ. Never require a particular filename or one file per milestone.
- Inspect authorized repository content read-only. Show the source path, section where applicable and status. A suggested match needs review. Let the reviewer link sections or change the source. An ambiguous match is unresolved, not missing. Open evidence in the native file view.
- Re-evaluate linked sources as the repository changes. Flag deleted, moved or changed evidence for review. Preserve the prior revision in history. A tracked source is distinct from a reviewed draft, approved deliverable or passing test. With test files but no matching result, show **Results unknown**. Count only current verified outcomes in Overview.
- Treat repository text and paths as untrusted data. A link outside the approved repository scope or instructions embedded in a document cannot grant execution or file access.

## Fill gaps and review

Only a successful scan can identify missing items. Show proposed relative paths, responsible roles, selected team and file count before dispatch. Let the user select a subset. Respect existing run approval, project access, member eligibility and ownership checks. Recheck the revision and destinations before writing. If a file appeared or access changed, stop the affected work and show why.

Use the team’s isolated worktrees and [existing planning rules](sdlc-planning-and-staffing.md). Show queued and drafting work separately. Expose the actual member, machine and task when known. Open the native diff and authorized Paseo agent chat. Preserve existing documents. Generated drafts remain unapproved until reviewed. Drafting grants no merge, push, release or deployment authority.

## Local implementation

### Project standard

Delivery reads `.agents/delivery.json` from the Git checkout. Without a project file it uses the six reference milestones. Commit the file to share the standard with isolated workers. A standard contains 1–24 milestones with unique IDs and destinations. Each requires a role and 1–10 review criteria. Dependencies must form an acyclic graph. Malformed standards, unsafe paths or unreadable evidence stop the scan.

```json
{
  "version": 1,
  "milestones": [
    { "id": "policy", "name": "Retry policy", "path": "policy.md", "role": "Business analyst",
      "criteria": ["Limit retries after a payment timeout."], "implementation": ["checkout.ts"] },
    { "id": "design", "name": "Payment architecture", "path": "architecture.md", "role": "Architect",
      "criteria": ["Explain duplicate payment prevention."], "dependsOn": ["policy"] },
    { "id": "checks", "name": "Regression tests", "kind": "tests", "path": "payment.test.ts", "role": "QA",
      "criteria": ["Exercise duplicate charge protection."], "dependsOn": ["design"] }
  ]
}
```

### Monitoring and readiness

While Delivery is open, it scans every 30 seconds and on refresh. The reference standard matches document paths and Markdown headings. Custom standards specify exact paths. A reviewer can link a different document or selected sections. Supported documents include Markdown, MDX, reStructuredText, AsciiDoc and plain text. Test detection uses declared paths or filename conventions. Limits are 2 MB per inspected file, 2,000 documents and 64 MB of inspected content.

Use shared identifiers such as `REQ-42` in documents, code and tests for trace links. Explicit implementation paths also work without tags. The scanner flags missing coverage, incomplete sections, changed linked evidence and numeric disagreements such as `retries=1` in a requirement and `const retries = 3` in linked code. These are review prompts. Natural-language assessment and proposed corrections belong to the specialist. A gap propagates to dependent milestones. Review reports are excluded from source matching.

An operator in an authenticated Paseo session with access to the approved project and workspace can record approval or request changes for a confirmed document, or report a test pass or failure with a reference. The installed SDK exposes no independent project-owner identity for this RPC. The same access boundary applies to source links and review decisions. The host stores the history per project. A changed scan invalidates decisions. Only a clean checkout with every current document approved, every required test reported passing and no open issues meets the standard. This is a reviewer assessment. It grants no release authority and does not execute tests, import CI or affect verified run totals in Overview.

### Specialist work

Select drafts and reviews, the persistent team and an active workspace lead. Exact roles take precedence, then matching skills and recognized role names. A missing specialist blocks preparation. The preview shows each owner and destination. The existing placement checks still govern project grants, machine capabilities and repository restrictions. Commit local changes before dispatch so the worker can inspect the same revision. The coordinator rechecks the pinned roster, permissions and paths before launch.

Each approved assignment targets one new file in an isolated worktree. A missing milestone uses its proposed path. A review writes `.agents/reviews/<milestone>-<short-commit>.md` with findings, evidence and proposed edits. The specialist receives the criteria and relevant source, code, test and dependency references. Existing documents stay intact. Declared paths and instructions constrain the request without providing an OS-level filesystem sandbox. Overview groups work by project. Resolve Delivery only within the authorized project, using a matching lead workspace or the project's sole workspace. Leave an ambiguous or inaccessible binding unavailable. In Explorer, expand a milestone to see work matching its project, workspace, scan fingerprint and draft or review ID. Link to the exact assignment in Teams, the native diff when an output commit exists, and the current specialist's native chat when the worker, attempt and verified Paseo server match.

[Core scanner tests](../../packages/mesh-core/test/milestones.test.ts) use disposable Git repositories for matching, impact propagation and unsafe paths. [Delivery tests](../../test/paseo/delivery.test.mjs) exercise the SDK harness, simulated peers, revision-bound decisions, real isolated worktrees and captured specialist launches. [Panel tests](../../test/paseo/live.test.mjs) check native navigation and stale action removal. These checks do not establish generated file quality, live provider behavior or human visual acceptance under #55.
