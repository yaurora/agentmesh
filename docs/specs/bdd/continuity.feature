Feature: Keep one approved run traceable through interruption and delivery
  @CT-01 @FR-9.1 @FR-9.5 @paseo
  Scenario: Review a goal before any dispatch
    Given an owner supplies a goal, constraints and a budget
    When the team proposes a plan and the owner edits an assignment manually
    Then the current proposal traces each requirement to criteria, tasks, outputs and owners
    And the owner sees placement reasons, missing capabilities, data movement, dependencies, budget and recovery gaps
    And no work starts before approval of the edited revision

  @CT-02 @FR-9.1 @FR-7.2 @core
  Scenario: A refusal blocks only the affected branch
    Given an approved plan has two independent tasks and one host's access is denied, stale or unverifiable
    When first attempts are dispatched
    Then the affected task creates no worktree, transfer or local substitute and reports its blocker
    And the other eligible task proceeds within its existing authority

  @CT-03 @FR-9.1 @core @paseo
  Scenario: Membership changes before dispatch
    Given the planned worker leaves before starting and a new capable machine joins
    When placement proposes the new target outside the approved plan
    Then no authority is inherited and the owner sees the changed plan
    When the owner approves the change and the receiver verifies admission
    Then exactly one attempt starts for the original task

  @CT-04 @FR-9.2 @core @paseo
  Scenario: Recover the brief without trusting a checkpoint as instructions
    Given approved edits and context were independently verified off-host before a later unsaved edit
    When the source disappears and a replacement inspects the task
    Then it sees the goal, decision, verified tree, last check, next step and uncovered interval without the original chat
    And corrupt, local-only or export, storage or restore denied copies cannot be restored remotely
    And saved notes do not confer authority

  @CT-05 @FR-9.2 @FR-9.3 @NFR-resilience @core @three-host
  Scenario: A partition is not proof that a writer stopped
    Given the original worker loses contact with a verified checkpoint elsewhere
    When a replacement is requested without proof of retirement or isolation
    Then ownership remains unresolved and no second writer starts
    When isolation is proven and the operator confirms the exact one-time handoff
    Then a new attempt on another machine resumes the same task from the verified tree
    And replay cannot start another writer and late results remain historical
    And only one completion reaches the lead

  @CT-06 @FR-9.3 @paseo @three-host
  Scenario: Replace a lead without restarting workers
    Given the lead session is lost during a run with pending questions and accepted results
    When an authorized replacement lead receives a fresh brief
    Then run, task and worker identities, questions and results are preserved
    And no approval or execution grant transfers with the report line

  @CT-07 @FR-9.3 @core @three-host
  Scenario: Resolve coordinator loss independently of worker recovery
    Given the coordinator is offline and two contenders lack proof of exclusive succession
    When each tries to claim new work
    Then neither can commit and independent work may continue only within existing grants
    When one contender proves exclusive authority and reconciles all outstanding claims
    Then only that successor can advance the same run and the returning stale coordinator cannot commit

  @CT-08 @FR-9.4 @core
  Scenario: A changed input invalidates dependent evidence only
    Given a consumer depends on an accepted output and an independent task has passed
    When that output changes or a combined candidate fails integration
    Then the consumer waits for the correct output and affected checks reopen with their source revisions
    And the independent result and source worktrees remain intact

  @CT-08 @FR-9.4 @core
  Scenario: Do not retry an unknown external effect
    Given an approved staging action loses its acknowledgement across restart
    When its external outcome cannot be verified
    Then replay and dependent writes are blocked and the unresolved effect is visible
    And a deployment acknowledgement alone proves neither artifact identity nor health
    And investigation cannot authorize publication, merge, production deployment or rollback

  @CT-09 @FR-9.4 @FR-9.5 @paseo @visual
  Scenario: One result requires current evidence for each criterion
    Given compact and wide clients inspect the same authorized run with failed, missing and stale checks
    When the owner opens a criterion and traces it to the attempt, diff, check producer and artifact
    Then both layouts agree on owners, coverage gaps, blockers and verdicts and neither shows verified
    And self-review, forged provenance, mismatched digests and runner outages cannot count as passes
    When all required independent checks pass for the exact combined candidate
    Then one verified result is shown without granting external release approval

  @CT-09 @FR-9.5 @FR-5.3 @paseo @visual
  Scenario: Keep task selection and protected details consistent
    Given a blocked task with two attempts, long host labels and an authorized conversation
    When the reviewer follows the dependency to its machine, handoff, conversation and result
    Then the same task, actual owner, last verified milestone and next action remain identifiable
    And requested and observed provider, model, route and measured costs are distinct with missing data marked unknown
    And a phone requires no horizontal graph navigation to inspect approval conditions
    And revocation hides protected messages and Git details and disables stale actions

  @CT-09 @FR-9.4 @core
  Scenario: Reuse approved evidence without double-counting outcomes
    Given approved project knowledge, revoked advice and a failed change with measured cost
    When delivery events are replayed after restart
    Then only authorized current excerpts can inform a recommendation with attributable sources
    And each measure exposes its population and missing data without duplicating charges or accepted changes
    And failed work counts toward spend and missing observations never imply zero cost or perfect quality

  @CT-11 @FR-9.6 @core @paseo
  Scenario: Independent sessions cannot reserve the same incompatible scope
    Given two runs and one participating standalone session contend for an overlapping path or shared resource
    When the reservation authority admits one and its response is lost across restart
    Then replay cannot duplicate ownership, charges or dispatch and unrelated work remains eligible
    And conflicts expose the permitted owner and next action without overwriting edits
    And changed scope requires review, unmanaged activity stays observational and the combined revision requires verification

  @CT-10 @FR-9.7 @core @three-host
  Scenario Outline: Independent writes converge without authorizing execution
    Given the origin is offline and two isolated survivors each record evidence and a competing proposal for one task
    And one survivor's clock is <skew> and it restarts with no acknowledgements
    And each survivor shows its own record as durable locally but not yet confirmed elsewhere
    When the survivors resume interrupted synchronization with duplicates in <order> order and the origin rejoins
    Then each survivor confirms storage on the other and every authorized view contains both evidence records once and the same unresolved conflict with both authors
    And there are zero dispatches, ownership changes or external effects
    Examples:
      | skew           | order    |
      | hours ahead    | forward  |
      | hours behind   | reversed |

  @CT-10 @FR-9.7 @core
  Scenario: Validate authors and scopes independently of forwarding
    Given a replica holds only one project scope and has accepted a signed record
    When a forwarder substitutes the author, alters content or delivers a malformed record
    Then the original is preserved and rejected records are neither applied nor forwarded
    And a nonmember or request outside the held scope receives an authorization error distinct from a network outage and no protected data
    And a partial-scope replica converges only on its held scopes

  @CT-10 @FR-9.7 @core
  Scenario: Removal quarantines concurrent changes
    Given a machine wrote before removal and independently while another survivor removed it
    When the survivors exchange their histories
    Then causally earlier records remain accepted and concurrent or later changes are quarantined on both survivors
    And the removed machine cannot synchronize further
