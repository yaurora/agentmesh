# Repository delivery in Paseo Explorer

**Approved target.** [Delivery / 01–03](../design/README.md) cover matching, drafting and review. See [UI-02–04](acceptance.md#pulse-mesh) for acceptance. This specification concerns repository deliverables. Runtime checkpoints still follow the [recovery contract](interrupted-task-recovery.md).

## User stories

1. As a maintainer, I want to see the repository’s milestones beside the file I am reading so I can understand delivery without leaving my workspace.
2. As a project owner, I want to map existing files and sections to the project standard so a combined document can cover multiple milestones without duplication.
3. As a reviewer, I want file presence, approval and test results shown separately so an old result cannot certify a changed revision.
4. As a lead, I want a team to draft only the missing deliverables I select so I can standardize an existing repository without overwriting its work.
5. As a contributor, I want to follow a draft to its owner, machine, diff and native chat so I can review changes in context.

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

The #86 scanner starts from the six reference milestones. It recognizes document paths and Markdown headings and lets a reviewer bind a file or several sections. It saves mapping history on the host for that project. The current scanner supports Markdown, MDX, reStructuredText, AsciiDoc and plain text documents. Test paths are heuristic. A scan fails on unsafe sources or when a document exceeds 2 MB or the document count exceeds 2,000. A missing mapped file needs review.

A reviewer selects gaps, a persistent team and an existing lead in the workspace. Selected files are assigned in roster order, with the proposed owner and path visible before plan creation. A team with repository restrictions must match the normalized Git origin. Team edits require preparing a fresh plan. Each approved task targets one missing path in a separate worktree. The coordinator checks eligibility and destination before launch. The declared path and worker instructions constrain the request. They do not provide an OS-level filesystem sandbox.

Explorer links the assignment to Teams, the lead's native chat and the native commit diff when an output head is available. Displaying the diff requires the commit to be available to Paseo. A linked document has no implicit approval. The scanner has no external approval or test-result importer. Overview counts passing run evidence only for the scanned commit and current attempt. Project-specific milestone sets beyond the reference set remain a target.

[Core scanner tests](../../packages/mesh-core/test/milestones.test.ts) use disposable Git repositories. [Delivery tests](../../test/paseo/delivery.test.mjs) exercise the SDK harness, simulated peers, a real isolated worktree and a captured agent launch. [Panel tests](../../test/paseo/live.test.mjs) check native navigation and stale action removal. These checks do not establish generated file quality, live provider behavior or human visual acceptance under #55.
