Feature: Place authorized tasks and return revision-bound evidence
  @SD-01 @FR-9.1 @core @paseo
  Scenario: Review caller-supplied work before execution
    Given the caller supplies work, constraints and checks for two approved repositories
    When the lead inspects the proposed assignments
    Then the plan identifies base commits, checks, owners, prerequisites and read or write intent
    And no inaccessible project is disclosed
    And cycles, unassigned tasks and missing required checks block approval
    And preview creates no ticket, agent or worktree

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
