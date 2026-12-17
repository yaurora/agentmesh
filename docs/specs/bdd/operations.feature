Feature: Inspect a live team, restore interrupted work and coordinate independent writers
  @OP-01 @FR-9.5 @FR-5.3 @paseo @visual
  Scenario: Navigate the same run by team, machine and dependency
    Given a named workspace run has a lead, two members on one machine and one agent with two tasks
    And one member delegates a permitted nested task with a failed prerequisite
    When the owner selects that task and changes views
    Then the selection persists and delegation is distinct from the blocking prerequisite and its owner
    And roles, requested and confirmed providers, verified and relayed facts and unknown values are distinguishable
    And participating idle machines are distinct from discovered but unassigned machines
    And the ordered accessible view exposes permitted activity, worktree, Git state and the current attempt's permission, follow-up and stop actions

  @OP-01 @FR-9.5 @core @paseo
  Scenario: Count visible leaves, not attempts or reported percentages
    Given one completed leaf, one failed leaf with a retry history and one unmeasured waiting leaf under a parent
    When a milestone report, a duplicate and an older report arrive
    Then the run shows 1 of 3 complete, separate failed and waiting states and no invented percentage for the unmeasured leaf
    And the report shows its source, phase and last confirmed time without satisfying dependencies or repeating a wakeup
    When a sequence gap, disconnect and plugin restart occur
    Then stale work remains visible until an authorized snapshot restores the same run and attempts without redispatch

  @OP-01 @FR-9.5 @FR-7.2 @paseo
  Scenario: Graph visibility does not confer access
    Given a hidden descendant, a forged update and a project whose access was revoked
    When the graph refreshes and an old control is used
    Then the hidden task contributes no names, edges or counts and the forged report has no effect
    And revoked data disappears and the stale action is denied without disclosing private details
    And switching hosts clears the old projection before the next snapshot

  @OP-01 @FR-3.2 @FR-9.5 @paseo
  Scenario: Legacy tasks do not acquire invented team history
    Given an ungrouped task and an A2A peer without graph extensions
    When the workspace reopens
    Then ordinary task status and supported artifacts remain available without inferred team links
    And unsupported graph or recovery actions are disabled with a reason

  @OP-02 @FR-9.2 @core @paseo
  Scenario Outline: Preserve the last known-good checkpoint
    Given an enrolled project with a prior verified copy and a live turn
    When capture is requested <trigger>
    Then capture waits for a safe point without interrupting execution
    And the manifest binds the exact task, attempt, sequence, base, resulting tree, relative edits and content digests
    And completed milestones, verified checks, omissions, next steps and uncertain effects are distinct
    And the new copy is local only until an authorized independent store durably verifies and acknowledges it
    Examples:
      | trigger                  |
      | at a milestone           |
      | by the operator          |

  @OP-02 @FR-9.2 @FR-7.2 @core
  Scenario Outline: Refuse incomplete or unsafe snapshots
    Given a valid checkpoint followed by <defect>
    When the worker attempts a new capture
    Then the new capture is not portable and the prior valid checkpoint remains available with the new gap visible
    And unauthorized views, discovery and audit contain neither checkpoint content nor secrets
    Examples:
      | defect                                               |
      | a partial write or missing required file             |
      | an oversized change or unsupported file type         |
      | an escaping path, symlink or unsafe Git metadata      |
      | credential material or unapproved local dependencies |

  @OP-02 @FR-9.2 @paseo
  Scenario: Retention changes what is recoverable
    Given a verified checkpoint is pinned for a proposed recovery
    When the operator cancels before dispatch
    Then no worker starts and evidence remains visible
    When the unpinned checkpoint expires or is deleted
    Then it is unavailable for restore and only the permitted audit history remains

  @OP-03 @FR-9.2 @FR-9.3 @core @paseo @three-host
  Scenario Outline: Resume exactly one verified tree after the writer stops
    Given status reconciliation proves the original writer retired or was independently isolated
    And a verified checkpoint is available for <destination>
    When the owner compares changes since capture, gaps, effects, permissions and destination and confirms the exact handoff
    And concurrent recovery requests race a restart after dispatch
    Then the durable claim reconciles to one new attempt using <method> without overwriting dirty work
    And the actual tree matches before execution and all required checks rerun
    And the old approval, old permission replies and late callbacks cannot advance the new attempt
    And dependents wait for its verified success and one summary reaches the caller
    And the audit identifies authorizer, previous and new owner, attempt and destination
    Examples:
      | destination                              | method                                   |
      | the original host with a matched session | verified same-session continuation       |
      | a replacement with an approved different provider and isolated source offline | a fresh isolated worktree and brief |

  @OP-03 @FR-9.2 @core
  Scenario Outline: Recovery is not inferred from a missing heartbeat
    Given the requested recovery has <blocker>
    When the operator tries to proceed
    Then no replacement starts, no outstanding effect is replayed and the reason and safe next action are shown
    And checkpoint history and existing user work remain intact
    Examples:
      | blocker                                           |
      | a permanently offline source without stop proof   |
      | a mismatched base, digest or resulting tree       |
      | stale operator confirmation or destination change |
      | an unknown migration or deployment outcome        |
      | incompatible provider or denied restore policy    |
      | an unresolved earlier dispatch claim              |

  @OP-04 @FR-9.6 @core
  Scenario Outline: Check normalized ownership across distinct clones and runs
    Given two independent runs and a participating standalone session request <scope>
    When the authority evaluates all requested resources before dispatch
    Then <outcome>
    And a denied request produces no worker, worktree, external effect or confirmed unused hold
    Examples:
      | scope                                                     | outcome                                  |
      | a folder and its file on different branches               | only one writer starts                   |
      | either endpoint of a rename or an unknown write scope     | overlapping writes serialize             |
      | the distinct folders api and api2                         | independent work may proceed in parallel |
      | a pinned read-only review and an unrelated repository     | both may proceed                         |
      | one migration, test environment or release target across repositories | incompatible mutations serialize |
      | a contract change and its consumer                        | the consumer waits for the agreed output |
      | several holds with one resource already owned             | the entire new request waits             |

  @OP-04 @FR-9.6 @paseo @visual
  Scenario Outline: Resolve competing assignments explicitly
    Given related work is suggested before starting a session without merging tasks or granting ownership
    And two participating sessions exchange a scoped interface proposal
    When the operator reviews a proposal to <resolution>
    Then the review shows permitted owners, scope, permissions, cost limits and dependency changes
    And cycles, stale approvals and unapproved changes are refused without losing edits or history
    And only after fresh approval and admission can <effect>
    Examples:
      | resolution  | effect                                                     |
      | split       | distinct owners start within the agreed interface          |
      | queue       | the follower use the accepted predecessor output and base  |
      | consolidate | the selected owner proceed with preserved prior edits      |

  @OP-04 @FR-9.6 @core @paseo
  Scenario: Detect drift even if worktrees merge cleanly
    Given an external edit, changed target or expansion beyond the reserved scope
    When the host compares actual writes with approved inputs during work and before integration
    Then affected work is held for review without changing original checkouts
    And a clean textual merge cannot pass a failed contract check and changed inputs reopen affected evidence
    And a returning previous owner cannot advance a transferred claim and late edits remain historical

  @OP-04 @FR-9.6 @paseo @visual @platform
  Scenario: Explain the boundary of enforcement
    Given a conflict with a restricted reservation and sessions with different enforcement capabilities
    When compact and wide clients inspect the blocker and access is then revoked
    Then each shows only the permitted reason and next action, hides revoked details and blocks stale commands
    And the protected audit traces the decision to its task, authority and integration receipt
    And a user can navigate from the conflict to the authorized owning task and back without losing selection
    And live evidence distinguishes enforced, advisory and unsupported operations without a production write or broader pairing rights
