Feature: Trace distributed delivery from objective to an observed outcome
  @SD-01 @FR-9.1 @core @paseo
  Scenario: Scope a change without publishing or executing its proposal
    Given a versioned source issue touches two repositories, an API consumer and a migration with incomplete impact evidence
    When the lead prepares an editable plan
    Then the stable change ID links the source revision, base commits, requirements, checks, owners, deliverables, prerequisites and read or write intent
    And known consumers, shared files, contracts and unknown impact are visible without naming inaccessible projects
    And cycles, unassigned requirements, missing checks and unreviewed impact gaps block approval
    And issue text grants no permissions and preview creates no ticket, agent or worktree

  @SD-01 @FR-9.1 @FR-9.6 @core
  Scenario: Admit parallel work without overbooking hosts or budgets
    Given an approved plan has independent tasks and a consumer waiting on a contract
    When eligible hosts compete for the last slot or budget allowance
    Then suitability, availability and comparable cost are shown only after enforcing project, provider, tools, hardware, residency and isolation constraints
    And an estimate cannot replace a required enforceable ceiling and at most one claim consumes the last allowance
    And independent admitted tasks run concurrently in separate worktrees at approved bases
    And overlapping writes serialize and the consumer waits for the accepted contract revision and required checks
    And lost acknowledgements across restart reuse the original claim without duplicated charges or work

  @SD-01 @FR-9.1 @FR-9.5 @paseo
  Scenario: Review proposed changes rather than widening active grants
    Given a member requests help and proposes a changed contract, scope or provider while work is in flight
    When the owner pauses dispatch and inspects the revised plan on desktop and mobile
    Then both views retain authorized history, active owners, differences, blockers and next actions without hidden task data
    And no new dispatch uses old approval, revoked access or missing enforcement
    And a child needs a separate narrowed grant and never receives the parent's sealed credential

  @SD-02 @FR-9.4 @core @paseo
  Scenario: Show all required matrix cells even when one fails
    Given a sign-in candidate requires independent review, dependency, secret and policy checks plus desktop, invalidation and mobile tests
    When desktop passes, invalidation fails and mobile has not run
    Then the criterion is failed with desktop passed, invalidation failed and mobile untested
    And the first blocker links the requirement, revision, change scope, executing host, actual environment, check and redacted evidence
    And only eligible bounded runners can supply results for their approved cells
    And the implementer's completion claim cannot satisfy a missing check

  @SD-02 @FR-9.4 @core
  Scenario Outline: Evidence must prove both independence and provenance
    Given policy requires read-only review by a non-contributor using a different served model
    When a required check presents <defect>
    Then the check cannot pass and the combined revision cannot advance
    Examples:
      | defect                                               |
      | self-review or the same confirmed model              |
      | unknown served model                                 |
      | forged producer identity or an ineligible environment |
      | an artifact with the wrong digest                    |
      | a superseded attempt, expired policy or changed base |

  @SD-02 @FR-9.4 @core @paseo
  Scenario: Repair only reproducible failures within the approved limit
    Given exactly one scoped repair is authorized with a time and resource ceiling
    When a runner outage occurs
    Then the cell is blocked for infrastructure review and consumes no repair
    When a reproducible product failure is recorded and the host restarts after charging the repair
    Then at most one isolated repair starts without changing the trusted checks
    And the finding retains severity, location, reproduction, candidate and independent disposition
    And only fresh evidence and confirmed resolution yield the same decision after replay
    And a new blocking finding or changed candidate invalidates readiness while preserving prior results
    And revoked viewers cannot inspect or act on cached evidence in either layout

  @SD-03 @FR-9.4 @core @paseo
  Scenario: Verify the integrated candidate before preparing publication
    Given current approved outputs across two repositories have individual passing checks
    When the release owner integrates in dependency order away from source worktrees
    Then a conflict, out-of-scope change or failed combined check blocks the chain and identifies the contributing tasks
    And only a passing combined revision can be marked ready with per-repository and environment evidence
    And a local draft traces requirements, candidate, checks, risks, exact proposed writes and remaining gates without publishing

  @SD-03 @FR-9.4 @core
  Scenario Outline: Require independent authority at every external boundary
    Given the reviewed candidate is ready but only the preceding action was approved
    When an operator requests <action>
    Then no external effect occurs without fresh human authority for that exact operation and destination
    And changed refs, payload, policy, target, artifact, expiry or replay invalidate the action
    And credentials remain at the enforcing broker with no arbitrary URL, redirect or direct network retry
    Examples:
      | action                    |
      | branch push               |
      | pull request publication  |
      | protected merge           |
      | staging deployment        |
      | production promotion      |
      | rollback                  |

  @SD-03 @FR-9.4 @core
  Scenario: Reconcile partial delivery after restart
    Given the first repository has a confirmed receipt and the second loses its acknowledgement after the write
    When the operator retries after restart
    Then the first receipt is retained and dependent writes wait for authoritative reconciliation of the original intent
    And a matching receipt is recorded once or the outcome remains unknown without replay or implied rollback

  @SD-04 @FR-9.4 @paseo
  Scenario: Investigate a regression without accidental promotion
    Given staging acknowledges a release but the artifact or health window is unverified
    When the operator checks the dashboard and later observes a synthetic regression
    Then accepted, observed digest and health remain distinct and missing telemetry is unknown
    And promotion pauses and approved read-only diagnostics lead to a sanitized isolated reproduction
    And the incident links the observed release, requirement, evidence and reviewed corrective run
    And any rollback proposal shows the prior verified artifact, compatibility and migration risks without executing it

  @SD-05 @FR-9.4 @core @paseo
  Scenario: Curate evidence rather than forwarding raw session content
    Given a proposed lesson links a confirmed finding, fix, test, incident and recovery environment to a new criterion
    When an authorized maintainer verifies sources, corrects the entry and approves reuse
    Then planning can preview only the reviewed excerpt, source revision and intended recipient within project policy
    And attachment rechecks both endpoints and carries no raw chat, credentials, executable authority or grants
    And unverified, expired, superseded or revoked entries disappear from suggestions and exports
    And unauthorized searches, summaries and drill-downs reveal neither content nor hidden counts

  @SD-06 @FR-9.4 @core @paseo
  Scenario: Reconcile outcomes by logical change rather than event volume
    Given a closed cohort has one accepted change costing 6 USD including repairs and one failed change costing 4 USD
    And two concurrent sessions have distinct usage receipts and a third has no attributable usage
    When the report reloads duplicate events after restart
    Then cost per accepted change is 10 USD with one accepted change, no cross-charging and separate unknown spend
    And requested and served models, billed and estimated amounts, currency, price source and coverage are distinct
    And each measure exposes cohort, window, units, numerator, denominator, missing data, freshness and authorized source records

  @SD-06 @FR-9.4 @core
  Scenario Outline: Apply the defined population to each measure
    Given <population>
    When the operator requests <measure>
    Then the reported value is <expected>
    Examples:
      | population                                                        | measure                      | expected                         |
      | one issue with all current PRs first reviewed after 3 hours        | issue-to-reviewed-PR time    | median 3 hours                   |
      | one eligible task with overlapping waits from 0 to 3 and 2 to 5 min | dependency wait              | 5 task minutes                   |
      | 2 first-pass successes in 4 assessed changes and 1 pending          | first-pass acceptance        | 2/4 with 1 pending               |
      | 1 confirmed defect for 2 releases with complete windows            | escaped defects              | 1/2                              |
      | 2 corrective actions and 1 required approval for 4 completed tasks | human interventions          | 2/4 with approval separate       |
      | 1 verified resume in 2 settled recoveries and 3 reconnects         | recovery success             | 1/2 with reconnects separate     |
      | 3 repairs on 1 of 4 assessed integrated changes                    | rework                       | 1/4                              |
      | 2 fully verified requirements of 3 on the current revision        | requirements with evidence   | 2/3                              |
      | no accepted changes                                                | cost per accepted change     | unavailable                      |
      | no complete observation window                                    | escaped defects              | unavailable                      |

  @SD-06 @FR-9.1 @core
  Scenario: Compare only eligible alternatives with comparable history
    Given a banned provider has the lowest cost and one eligible cohort lacks minimum sample or comparable coverage
    When placement considers historical outcomes
    Then the banned choice cannot be selected and incomplete comparisons show insufficient evidence
    And qualifying comparisons explain task class, environment, samples, exclusions, quality, cost, wait and rework without bypassing plan approval

  @SD-07 @FR-9.4 @external
  Scenario: Trace a requirement across the complete delivery lifecycle
    Given a controlled two-repository change has an approved plan, independent reviewers and an authorized disposable delivery target
    When a check fails, is repaired and passes but the required mobile cell is still missing
    Then delivery remains blocked and changing the candidate invalidates the previous approval
    When all current checks pass, separate approvals are recorded and the approved artifact is observed on the target
    Then the lead can trace the source requirement through both inputs, review, repair, deployed digest and verified lesson
    And a less privileged operator sees only permitted evidence and metrics
