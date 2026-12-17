@ADR-0011
Feature: Collaborate through one owner's open Paseo app
  Background:
    Given the owner has added hosts A and B to the same Paseo app
    And both are online with compatible Agent Mesh installations
    And neither has a mesh node, a hub, native pairing or a saved connection to the other daemon

  @HF-01 @FR-10.1 @paseo @desktop
  Scenario Outline: Prove two host-bound RPCs with only one screen open
    Given only A's Mesh screen has ever been opened
    When the app starts its first introduction cycle after <event>
    Then by the end of that cycle each daemon has answered the other's fresh challenge through its own installation
    And each verified server ID matches that daemon's self ID and online app entry
    And each shows exactly one other mesh machine without a trust prompt or manual network setup
    And disposed callbacks cannot deliver messages and no node or native pairing call occurred
    Examples:
      | event                  |
      | first connection       |
      | B reconnects           |
      | B's plugin reloads     |
      | B's connection changes |

  @HF-01 @FR-10.1 @phone
  Scenario: Introduce from the phone without prior desktop membership
    Given a phone is the only app connected to both fresh installations
    When the owner opens Mesh on B only
    Then both hosts confirm each other in the first sync cycle without another pairing decision

  @HF-02 @FR-10.1 @FR-5.3 @FR-7.1 @paseo
  Scenario Outline: A configured host is not proof of a working route
    Given <condition>
    When the owner opens Machines and inspects collaboration readiness
    Then the diagnostic is <reason> and gives the affected host and next action
    And B is not a dispatch target and Teams remains readable
    And no challenge is accepted, agent launched, credential requested or alternate route used
    Examples:
      | condition                           | reason                    |
      | B went offline                      | offline                   |
      | B's plugin was disabled              | plugin unavailable        |
      | B's protocol version differs         | incompatible version      |
      | the two client runtimes are isolated | collaboration unavailable |
      | B's server ID differs from its claim | identity mismatch         |
      | B refuses access                     | access denied             |

  @HF-03 @FR-10.1 @FR-7.2 @core @paseo
  Scenario Outline: Require mutual proof before listing or sharing
    Given <invalid proof>
    When the introduction is processed
    Then no new active pair is admitted and no existing pin is overwritten
    And the unverified claimant gets no manifest, project, team state or task access
    Examples:
      | invalid proof                                      |
      | an outside host claims B's label and server ID     |
      | two installations claim the same server ID        |
      | B presents a different key from its pinned key     |
      | a challenge names a different recipient or key    |
      | the signed protocol version was altered           |
      | an expired challenge is presented                 |
      | a used response is replayed                       |
      | only A has confirmed the introduction             |

  @HF-04 @FR-7.2 @FR-7.3 @FR-9.1 @FR-10.2 @core @paseo
  Scenario Outline: A receiver rejects a disallowed delivery before doing work
    Given A and B have confirmed each other and A has queued a dispatch for B
    And <violation>
    When B evaluates the request
    Then the request is rejected with a reason and no new grant, worktree, launch or output transfer
    And the app does not launch directly, switch transport or substitute a local worker
    Examples:
      | violation                                                         |
      | the sender, recipient, operation or request ID was altered         |
      | the payload differs from its signed digest                        |
      | the signature is invalid                                          |
      | the message violates its schema or exceeds its declared limit     |
      | the sender is no longer a member                                  |
      | approval is for an earlier run revision                           |
      | the execution grant is missing or expired                         |
      | the repository or relative path is outside the approved scope     |
      | the worker's provider signed out after selection                  |
      | the requested mode is not allowed                                 |

  @HF-05 @FR-4.1 @FR-4.2 @NFR-resilience @FR-9.1 @FR-10.4 @FR-10.5 @FR-10.6 @desktop @paseo
  Scenario: Complete real work with the only app closed during execution
    Given the owner approved a run with an automatic member on A and a member pinned to B
    And both have the same repository at different paths with no shared push destination
    When A dispatches a coding task to B and the owner closes the app after acceptance
    Then A has a durable task handle before completion and B runs one session in its own worktree
    When B finishes under its existing grant while the app is closed
    Then B retains the result locally and no new cross-host delivery occurs
    When the owner reopens the app and synchronizes twice
    Then A shows one completed attempt with B's actual provider and one verified result
    And the returned bundle resolves to B's head under the run's reserved task ref on A
    And neither checkout nor any user branch on A changed

  @HF-06 @FR-4.3 @FR-4.4 @FR-7.3 @FR-9.6 @NFR-resilience @paseo
  Scenario Outline: Closing the last app confers no new authority
    Given B is working under an existing grant and all connected apps close
    When the next operation requires <authority> not available to B
    Then the affected operation waits and B retains the request and prior progress
    And no new handoff, approval or reservation is inferred from the disconnect
    When an app reconnects both hosts after the original grant was revoked
    Then queued work is rechecked and blocked and the owner sees the outstanding decision
    Examples:
      | authority              |
      | provider permission    |
      | resource reservation   |
      | protected run decision |

  @HF-07 @FR-4.2 @FR-4.3 @NFR-resilience @core @paseo
  Scenario Outline: Retried delivery is not a second attempt
    Given A persisted request R for B before sending and B recorded acceptance before launch
    When <event> and the original request is delivered again
    Then both hosts reconcile the original attempt with one workspace and at most one launch
    And a completed request returns the original result without repeating its effects
    Examples:
      | event                                       |
      | the acceptance reply is lost                |
      | two apps deliver R concurrently             |
      | A restarts after sending                    |
      | B reloads before replying                   |

  @HF-07 @FR-4.2 @FR-7.2 @core
  Scenario: A request key cannot authorize different content
    Given B accepted a request from A and retained its digest
    When A sends a validly signed different payload under that request ID
    Then B reports a conflict and preserves the original attempt without another launch

  @HF-07 @FR-4.2 @FR-9.2 @core
  Scenario: Lost launch evidence is not a confirmed refusal
    Given a crash left it unknown whether B started the worker
    When the app reconciles and cannot verify the worker state
    Then the attempt stays unresolved with no replacement launch or ownership transfer

  @HF-08 @FR-10.1 @FR-9.7 @paseo @desktop
  Scenario: Explicit removal wins over cached membership
    Given A and B are introduced and a second app holds their old bindings
    When B goes offline and the owner removes B from Mesh on A
    Then A immediately blocks B and retains the removal for offline recipients
    When the stale app reconnects with pending messages
    Then removals are reconciled before ordinary traffic and B is not readmitted
    And queued requests, results and state exchange with B are denied
    And simply disconnecting an unrelated app does not revoke any other machine

  @HF-09 @FR-6.2 @FR-7.2 @FR-8.2 @NFR-observability @paseo
  Scenario: The app carries identities and bounded operations, not credentials
    Given each installation has distinct canary secrets and a local repository path
    When introductions, dispatch, a refusal and result delivery are observed
    Then the registry exposes no generic RPC or private key
    And messages, diagnostics, notifications, logs and shared records contain no local path or canary secret
    And the audit distinguishes verified app identities, request, attempt, target and outcome

  @HF-10 @FR-1.3 @FR-7.1 @FR-7.4 @FR-10.1 @core @paseo
  Scenario: Existing Google work cannot change identity or transport
    Given a prior Google task, grant and signed history exist under the same display label as B
    When the app introduces B without verified continuity to that Google identity
    Then the records remain separate and the original task retains its original route
    And no peer header, grant, bridge credential or historical signature is synthesized or converted
    And an app-only identity cannot call the Google MCP or A2A bridge
