@target
Feature: Pulse Mesh in Paseo
  The global views manage projects, teams and machines.
  Delivery tracks evidence in the active repository.

  @UI-01 @J5 @FR-11.1 @paseo
  Scenario: Enter Mesh from the native sidebar
    Given the Agent Mesh client is installed
    When I press its sidebar row
    Then its registered Mesh screen opens and the row reflects selection

  @UI-01 @J5 @FR-11.1 @paseo @visual
  Scenario Outline: Enter the global overview
    Given a fresh <layout> Mesh screen without a deep link
    When the primary navigation renders
    Then its destinations in order are Overview, Teams, Machines and Settings
    And only Overview is selected
    Examples:
      | layout  |
      | wide    |
      | compact |

  @UI-01 @J5 @FR-11.1 @visual
  Scenario: Open a decision in the right project
    Given Checkout and Invoices have tasks with the same title
    And only Checkout has a decision waiting for me
    When I open Overview and select that decision
    Then the decision precedes project summaries and opens the Checkout task and attempt
    And returning preserves selection without a second host header, goal form or machine setup toolbar
    And a project without evidence has no invented completion or backup percentage

  @UI-02 @J5 @FR-11.2 @paseo
  Scenario: Contribute Delivery to Explorer only
    Given the Agent Mesh client is installed
    When Paseo collects its workspace panel registrations
    Then exactly one Delivery panel is registered and its only location is Explorer

  @UI-02 @J5 @FR-11.2 @visual
  Scenario: Inspect a repository without starting a run
    Given the workspace has an open file and no goals
    When I select Delivery beside Files and Changes
    Then the file stays visible and the sidebar identifies the repository revision and scan freshness
    And selecting a source opens the native file without a new main Delivery tab or plugin chat
    And no run or draft is created

  @UI-03 @J5 @FR-11.2 @visual
  Scenario: Reuse sections instead of duplicating deliverables
    Given the project standard includes BRD, PRD, HLD, architecture, feature specs and tests
    And docs/product.md contains product requirements and two possible business sections
    And docs/design.md contains both architecture and high-level design
    When I confirm the suggested BRD sections and link the HLD section
    Then four milestones point to the two existing files and their selected sections
    And the remaining gaps are feature specs and tests
    And no source file is written or marked approved

  @UI-03 @J5 @FR-11.2 @visual
  Scenario: Evidence follows the inspected revision
    Given revision A has approved requirements and passing tests
    When I switch to revision B with changed requirements and tests but no test run
    Then the requirements need review and the tests show results unknown
    And Overview does not count A's verdicts as verified for B

  @UI-03 @J5 @FR-11.2 @visual
  Scenario Outline: Do not confuse inaccessible sources with missing work
    Given an authorized repository was previously scanned
    When <failure>
    Then the panel identifies the problem without disclosing inaccessible data
    And the affected source cannot trigger draft creation
    Examples:
      | failure                                              |
      | the new workspace cannot be bound to a repository    |
      | the repository scan fails                            |
      | access to the source is revoked                      |
      | a proposed source resolves outside the allowed tree  |

  @UI-04 @J5 @FR-11.2 @visual
  Scenario: Draft only the selected gaps
    Given BRD, HLD and feature specs are missing and the PRD exists
    When I select BRD and HLD and approve the displayed team, scope and paths
    Then the team drafts only the two selected files in isolated worktrees
    And I can trace each draft to its task, member, machine, native diff and authorized chat
    And the PRD is unchanged and neither draft is approved, merged or pushed

  @UI-04 @J5 @FR-11.2 @visual
  Scenario Outline: Recheck before a draft is written
    Given an approved proposal to create a missing BRD
    When <change> before the first write
    Then the affected task reports the conflict and writes nothing
    Examples:
      | change                         |
      | a contributor adds the BRD     |
      | the approved revision changes  |
      | the team loses project access  |

  @UI-05 @J6 @FR-11.3 @visual
  Scenario Outline: Reuse a member without sharing project memory
    Given I create Nova with an avatar, role, skills, tools, prompt, memory instructions and <stack>
    When I add Nova from the library to a template team and another team
    And I change Nova's reporting line and role in only the template team
    Then the org chart shows the new manager and role in that team only
    And the other team and the pinned run retain their assignments
    And neither project memory nor tool approval is copied to the other team
    Examples:
      | stack                     |
      | a PostgreSQL focus        |
      | no technology preference  |

  @UI-06 @J6 @FR-11.3 @visual
  Scenario: Separate messages from reporting lines
    Given Nova reports to Atlas and sends a message to Sage in the displayed time window
    And Atlas and Nova have exchanged no messages in that window
    When I open Live and select Nova
    Then I see Nova's task and actual machine with a directed Nova to Sage exchange and timestamp
    And no communication edge is inferred between Nova and Atlas
    And the compact hierarchy preserves the selected attempt and opens its native chat

  @UI-06 @J6 @FR-11.3 @visual
  Scenario: Stale activity cannot reveal a revoked conversation
    Given I inspected a member's messages and then lost connection
    When access to the conversation is revoked and I reconnect
    Then stale controls were disabled during the outage
    And the revoked content and its communication edge are absent

  @UI-07 @J7 @FR-11.4 @paseo
  Scenario Outline: Inspect the discovered peer in either layout
    Given a <layout> screen with verified peer builder offering a2a coding
    When I select builder in Machines and inspect its details
    Then the inspector identifies builder and its a2a coding service
    Examples:
      | layout  |
      | wide    |
      | compact |

  @UI-07 @J7 @FR-11.4 @visual
  Scenario: Make available peers visible without implying connection
    Given two discovered unconnected peers, one connected peer and one offline peer
    When I select the connected peer
    Then both available peers alone show a repeating cyan pulse and a text label
    And reduced motion replaces the pulse with a static highlight
    When one available peer connects and the other becomes unavailable
    Then neither pulses and their text states differ

  @UI-07 @J7 @FR-11.4 @visual
  Scenario: Manage a verified node in one inspector
    Given an eligible disconnected machine and an unapproved project
    When I connect the machine and assign an approved project and available skill
    Then the assignments affect only the selected machine and grant no unapproved access
    When I disconnect the machine
    Then membership remains but new work cannot be sent
    When I explicitly remove the machine
    Then it leaves the normal map and cannot receive new work on reconnect

  @UI-08 @J7 @FR-11.4 @paseo
  Scenario: Enter rename from a discovered node
    Given a wide screen with verified peer builder offering a2a coding
    When I select builder in Machines and choose Rename machine
    Then the Friendly name editor offers Save name, Cancel and Use reported name

  @UI-08 @J7 @FR-11.4 @visual
  Scenario Outline: Keep personal labels separate from verified identity
    Given a <node> and another peer already named Build Mac
    When I rename the first node to Build Mac and reopen the inspector
    Then my map, team and task views show the new name with the original identity available
    And another viewer's labels, both hostnames, peer IDs, routes and grants are unchanged
    When I cancel another edit and then restore the reported name
    Then cancellation preserved Build Mac and restoration displays the reported name
    Examples:
      | node               |
      | local machine      |
      | discovered machine |
      | connected machine  |
      | offline machine    |

  @UI-09 @FR-11.5 @visual
  Scenario: Keep everyday settings small and defaults safe
    Given a host with saved defaults and no unattended launch consent
    When I open Settings
    Then the initial controls cover only agent defaults, tool requests and notifications
    And advanced settings are collapsed and node assignments remain in Machines
    When I enter an invalid advanced override
    Then validation prevents saving and existing defaults and permissions are unchanged

  @UI-09 @FR-11.5 @visual
  Scenario Outline: Keep actions usable across form factors
    Given long machine and member names with enlarged text in the <theme> theme
    When I navigate the four destinations and Explorer on wide and compact layouts
    Then names, status and actions remain readable and reachable by keyboard and touch
    And status has a text equivalent and the selected task survives the layout change
    Examples:
      | theme |
      | dark  |
      | light |
