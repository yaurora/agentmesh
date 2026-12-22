Feature: Distinguish deployment evidence, platform support and deferred scope
  @RL-01 @M0 @J1 @FR-7.1 @nat
  Scenario: Establish the actual transport before publishing protected operations
    Given two enrolled disposable hosts on separate NATs with independently known identities
    When the operator completes both rounds of the M0 runbook and a live Paseo workspace list and unique prompt
    Then all six transport observations agree with receiver evidence for identity, bearer injection and rewritten card routing
    And anonymous access is rejected and both hosts confirm the unique reply
    And the report separates listing and prompt latency, identifies versions and classifies path and security only from observed evidence
    And any missing check keeps execution and pairing unpublished

  @RL-02 @M1 @J2 @J3 @FR-4.4 @FR-7.3 @external
  Scenario: Verify asynchronous delegation on the installed package
    Given two enrolled hosts have passed the transport prerequisites for an authorized isolated trial
    When A discovers B, starts a remote worktree agent and ends its turn
    Then B's permission request queues for A and the owner's denial in the panel reaches B
    And both stores agree on the denial and completion, with one wakeup per distinct event
    And an external A2A smoke task on the installed bridge returns its expected artifact

  @RL-03 @M2 @FR-5.3 @FR-9.5 @NFR-portability @visual
  Scenario Outline: Human review of native and web surfaces
    Given <client> shows long labels, full IDs in details and larger text in each Paseo theme
    When a reviewer traverses Machines, Tasks when available, Settings, workspace and composer controls
    Then state and next action are legible in text, selection persists and focus or touch navigation reaches each supported action
    And no approval condition is clipped and technical identifiers do not displace the primary action
    And the verdict records client, layout, theme, build and reviewer separately from simulated render checks
    Examples:
      | client                   |
      | Desktop wide             |
      | Web wide and compact     |
      | iOS compact              |
      | Android compact          |

  @RL-04 @M3 @FR-3.1 @FR-4.2 @FR-7.4 @external
  Scenario: Reconcile a streamed task across a dropped connection
    Given an authorized A2A task with a bounded tracked-file diff and an outstanding permission
    When streaming disconnects during a decision and the caller restarts
    Then polling restores the existing task, permission decision, final revision and bounded artifact without replay
    And the former credential cannot authorize another peer or out-of-scope operation
    And the security and failure checklist retains separate results for denial, expiry, revocation and reconnect

  @RL-05 @M4 @FR-1.2 @FR-3.3 @deferred
  Scenario: Future Orca interoperability is not a Paseo v1 pass
    Given a future Orca trusted-worker adapter and Paseo share the host-independent core
    When each delegates an A2A 1.0 task to the other and inspects it through MCP
    Then both directions return a correlated result without host-specific imports in core
    And any CLI fallback is documented against the exact Orca host API gap

  @RL-06 @NG-1 @NG-2 @NG-3 @NG-4 @NG-5 @FR-1.1 @FR-10.1 @paseo
  Scenario: Keep v1 within its published boundaries
    Given the ordinary one-owner Paseo distribution and an unrelated machine outside the app
    When reviewing its dependencies and changing an uncommitted local file during a team run
    Then the app team cannot list or admit the unrelated machine and no live checkout mirroring occurs
    And no custom network control plane, host core patch or Orca runtime is required or shipped
    And the documented shared-runtime exception has an explicit unsupported state rather than an internal SDK bypass
