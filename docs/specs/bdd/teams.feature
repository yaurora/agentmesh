Feature: Persistent teams on one owner's machines
  Except during first introduction, A and B are mutually introduced machines.

  @TM-07 @FR-10.1 @paseo
  Scenario Outline: Verify the original node-backed introduction independently of the hub-free proposal
    Given two enrolled app hosts run the plugin and a third unintroduced peer claims the same server ID
    When the app introduces the enrolled hosts using <method>
    Then both hosts verify the authenticated peer challenge and record each other once
    And only the introduced pair can see each other, exchange manifests or request work
    And no daemon password, relay key or pairing URL is copied
    When one machine explicitly removes the other and an offline installation rejoins
    Then the removal reaches that installation and prevents further exchange
    Examples:
      | method                                                    |
      | the shared installation registry                          |
      | the recipient opening the one-time notification when the registry is unavailable |

  @TM-07 @FR-10.1 @phone
  Scenario: Repeat first introduction on a phone
    Given two fresh enrolled Macs are in the same owner's phone app with no prior introductions
    When the owner opens Mesh on the phone without a desktop app connected
    Then both hosts record each other in one cycle with no separate trust prompt

  @TM-07 @FR-10.1 @FR-10.4 @FR-10.5 @desktop
  Scenario: Demonstrate the agent teams release independently of the proposed transport
    Given two freshly installed Macs in one Paseo app with the tested transport prerequisites recorded
    When the owner opens Mesh
    Then both confirm membership within one sync cycle without a second trust screen
    When the desktop owner approves a team with an automatic member and another pinned to the second Mac
    Then both Macs participate and the first verifies the second's returned Git bundle without a shared push remote

  @TM-01 @FR-10.2 @core @paseo
  Scenario: Only verified, current capabilities qualify a machine
    Given B has bound and unbound projects, a signed-in provider and a required skill
    When A receives B's manifest and B later signs out and reconnects
    Then A sees OS, architecture, hardware, providers, models, modes, readiness, tools, skills, load and bound repository IDs
    And no credentials, local paths or unrelated project names appear
    And stale data shows its age and the refreshed manifest excludes the unavailable choice from placement

  @TM-02 @FR-10.3 @FR-9.7 @core @paseo
  Scenario: Team changes do not rewrite approved work
    Given a team assigned to two repositories has a lead, report lines, process, tools, skills and scoped memory
    And a run for repository X is approved at revision 3
    When the owner adds, edits and removes members, saves revision 4 and restarts the plugin
    Then the roster, instructions, defaults, memory and assignments survive for new runs
    And the approved run keeps revision 3 until reviewed again
    And a session for repository Y never receives X-only memory

  @TM-02 @FR-10.3 @FR-9.7 @core
  Scenario: Concurrent edits on two machines preserve both changes
    Given A and B independently change distinct fields and give the same member different instructions
    When replicas synchronize in either order
    Then both distinct changes survive and the two instructions remain an attributed conflict until resolved

  @TM-02 @FR-10.3 @FR-10.5 @paseo
  Scenario: Import a team once without ongoing file synchronization
    Given a paseo-agent-team file in .agents/teams defines roles, an orchestrator and folders
    When the owner imports it and later edits the source file
    Then the orchestrator is lead and members retain imported provider, model, effort and instructions
    And folders become project instructions and later file edits do not modify the imported team

  @TM-02 @FR-10.3 @FR-10.6 @paseo
  Scenario: Upgrade preserves runs without inheriting execution permissions
    Given an existing run, a legacy relationship and saved gateway settings
    When team support migrates the run and both machines complete verified introduction
    Then the run retains its members as a team and existing task IDs and history are preserved
    And obsolete trust levels and shares do not grant new execution rights
    And the gateway settings are ignored with a one-time notice and cannot block native launch

  @TM-03 @FR-10.2 @FR-10.4 @FR-9.1 @core
  Scenario: Rank eligible workers and respect pinned order
    Given candidates differ in provider, model, tools, skills, OS, hardware and repository availability
    When placement evaluates the same task for automatic and pinned members
    Then candidates failing any hard requirement are excluded with reasons
    And automatic placement prefers an existing task session, then an existing clone, lower load and owner order
    And pinned placement considers only its listed machines in order

  @TM-03 @FR-10.4 @FR-9.1 @core @paseo
  Scenario Outline: Recheck at dispatch before starting any session
    Given B loses a required capability after the plan is approved
    When B refuses before any launch for <placement>
    Then <outcome>
    And B starts nothing and no ineligible local substitution occurs
    Examples:
      | placement                                      | outcome                                     |
      | a member pinned only to B                      | the task waits with B's reason              |
      | an automatic member with another approved host | the next eligible host starts once          |
      | an automatic member needing expanded scope     | the new target waits for review             |

  @TM-03 @FR-10.4 @FR-10.5 @core @paseo
  Scenario: One member can own distinct sessions, never two writers for one task
    Given one member has a concurrency limit of two and a live session for task X on A
    When X continues, task Y starts on B and task Z requests a third slot
    Then X reuses its session and Y gets a separate task branch and worktree at its approved base
    And both sessions identify the team, member and task and Z waits for capacity

  @TM-04 @FR-10.5 @core
  Scenario Outline: Bind a repository by origin rather than checkout path
    Given the requested repository ID is the lowercase origin host and path without credentials or .git
    When the receiving machine finds <matches>
    Then <result>
    Examples:
      | matches                                  | result                                         |
      | one equivalent SSH or HTTPS origin       | only that local project binds automatically     |
      | several matching clones                  | the owner must select one before dispatch      |
      | only a fork and cloning is disabled      | the repository is missing and dispatch waits   |
      | no clone and approved cloning is enabled | cloning uses only the receiver's credentials   |
      | a project with no remote for assignment  | assignment is rejected                         |

  @TM-04 @FR-10.5 @FR-7.2 @core
  Scenario: Repository instructions can restrict but never expand a member's scope
    Given a member has a reviewed write scope, provider list and tools
    When .agentmesh/teams/review.json adds checks, narrows folders, names an unknown member and requests broader access
    Then the checks apply and reservations default to the narrower owned folders
    And the unknown member is reported and no wider path, tool or provider becomes available
    And the task carries a repository ID, base commit and relative paths only

  @TM-05 @FR-10.5 @core @paseo
  Scenario: Resume a declared transfer from its acknowledged boundary
    Given an authorized participant in run-1 expects task-1 to return a base-to-head Git bundle and a declared SHA-256 artifact
    When the transfer is interrupted, resumes and repeats an acknowledged chunk
    Then only complete verified content is published once under refs/agentmesh/run-1/task-1 and the run's artifact store respectively
    And the Git head and artifact digest match the declarations without pushing or modifying any user checkout

  @TM-05 @FR-10.5 @FR-7.2 @core
  Scenario Outline: Reject unsafe inputs without publishing partial output
    Given a transfer request contains <problem>
    When the transfer is evaluated
    Then the failure identifies <reason> without publishing a ref or artifact or exposing unauthorized bytes
    Examples:
      | problem                                        | reason              |
      | a truncated bundle or wrong head               | verification failed |
      | an altered chunk or mismatched artifact digest | verification failed |
      | an undeclared digest or another run's output   | access denied       |
      | a filesystem path instead of a digest          | invalid request     |
      | an output above the applicable checkpoint cap  | size limit exceeded |

  @TM-06 @FR-10.3 @FR-10.6 @FR-7.3 @paseo
  Scenario Outline: Resolve launch settings on the executing host
    Given B has an allowed signed-in provider and <configuration>
    When B evaluates a member's session request
    Then <decision>
    And no gateway wrap, credential transfer or provider outside the allowed list is used
    And each launched attempt records resolved settings, their sources, actual model and measured usage or unknown
    And any permission prompt reaches the owner through Paseo and notifies the lead without granting permission
    Examples:
      | configuration                                  | decision                                        |
      | an explicit allowed reviewed mode              | the member's mode wins                          |
      | unset member options and a reviewed auto mode  | B's defaults apply with the reviewed auto mode  |
      | no reviewed auto mode and a safe default       | the provider default applies                    |
      | only unattended mode without member permission | launch is blocked                               |
      | an explicitly allowed and approved unattended mode | that mode can launch under host policy       |
