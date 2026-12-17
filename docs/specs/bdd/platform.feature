Feature: Preserve the platform and Google AgentMesh contracts independently of app delivery
  @PL-01 @FR-1.1 @FR-1.2 @core
  Scenario: Run the reusable core without a host SDK
    Given only an in-memory HostRuntimeAdapter with no optional native pairing support
    When discovery, project inspection, worktree creation, agent lifecycle, permission events, callbacks and cancellation run
    Then the core completes the supported operations without Paseo or Orca imports or daemons
    And unsupported native pairing is reported without bypassing the adapter

  @PL-02 @J1 @FR-1.3 @NFR-portability @core @platform
  Scenario Outline: Enrolled nodes return the same verified discovery result
    Given a <system> node has providers with verified labels and a verified peer with no labels
    When discovery requests multiple exact labels without a type and separately with mcp, a2a, acp, inference and egress
    Then the ready snapshot contains the local ID and only services satisfying all filters
    And the unlabelled peer appears for an unfiltered query and egress names grant no access
    And a successful empty catalog is distinct from initial refresh and from failed verification
    Examples:
      | system  |
      | macOS   |
      | Linux   |
      | Windows |

  @PL-02 @FR-1.3 @FR-7.1 @core @paseo
  Scenario Outline: Google discovery cannot fall through to the app route
    Given a prior ready peer list and an online Paseo app connection
    When the Google route reports <failure>
    Then the failed refresh clears published peers and returns an actionable structured error
    And no local execution, app delivery, unauthenticated TCP or gateway change occurs
    Examples:
      | failure                     |
      | unreachable node            |
      | non-ready health response   |
      | HTTP 401                    |
      | HTTP 403                    |
      | unverified identity         |
      | unverified label evidence   |

  @PL-03 @FR-2.1 @FR-2.2 @J2 @core @nat
  Scenario: Orchestrate through the authenticated MCP proxy in both directions
    Given two enrolled nodes behind separate NATs with permitted projects and static loopback MCP services
    When each uses the other's peer-specific proxy to inspect node, projects and workspaces and create a worktree
    Then each can spawn, prompt, observe status and activity, answer a permission, receive a callback and cancel its agent
    And a permitted third-party MCP service can be invoked independently of the orchestration tools
    And missing bridge authentication or an unverified caller yields no protected data or action

  @PL-04 @FR-3.1 @FR-3.2 @FR-3.3 @J3 @core @external
  Scenario Outline: A2A 1.0 works with an external participant
    Given a node advertises a valid rewritten Agent Card with supported skills and modes
    When <caller> inspects the card and submits a task to <receiver>
    Then SSE and polling agree on submitted, working, input-required and completed states after a decision
    And the caller receives a completion update with summary, repository, branch, commit and diff statistics
    And separately failed and canceled tasks report failed and canceled rather than completed
    Examples:
      | caller          | receiver        |
      | external client | Paseo bridge    |
      | Paseo agent     | external expert |

  @PL-05 @FR-4.1 @FR-4.2 @FR-4.3 @FR-4.4 @J2 @NFR-resilience @paseo @external
  Scenario Outline: A long task outlives the caller's turn
    Given a Google <protocol> task takes at least three minutes and the caller ends its turn
    When <side> restarts during the task and the caller starts another turn
    Then both stores recover the same mesh task ID, peer ID, protocol, remote task ID and available agent ID returned before completion
    And authenticated callbacks retry with exponential backoff and missed updates reconcile by polling
    And one terminal summary queues for the originating agent without interrupting its active turn
    Examples:
      | protocol | side   |
      | mcp      | caller |
      | mcp      | callee |
      | a2a      | caller |
      | a2a      | callee |

  @PL-05 @FR-4.2 @core
  Scenario: Confirmed refusal leaves no active task
    Given the worker created a workspace but confirmed that agent spawn was refused
    When the caller retries with the same idempotency key
    Then no refused attempt remains active and the existing workspace is reused

  @PL-05 @FR-4.3 @FR-4.4 @FR-7.3 @paseo
  Scenario: A decision on the peer supersedes a delayed prompt
    Given an A2A task awaited input and the caller disconnected
    When the peer resolves the permission before reconnection
    Then reconciliation reflects the decision without repeating the prompt or permission wakeup
    And duplicate, suppressed or rate-limited user notifications do not change task state
    And notification open and data payloads each stay within 1024 bytes

  @PL-05 @FR-4.3 @FR-4.4 @paseo
  Scenario Outline: Wake on a current event only
    Given the original agent is active and a delegated task <event>
    When a forged callback and then the authentic callback arrive
    Then only the authentic update queues a summary and the active turn continues
    Examples:
      | event                     |
      | blocks on permission      |
      | fails                     |
      | closes unexpectedly       |

  @PL-06 @FR-5.1 @NFR-latency @paseo
  Scenario: Opening an agent does not wait for discovery
    Given slow discovery, policy-disabled tools, a name collision and interactive Pi and history opens
    When hook durations and injected capabilities are recorded for each opening
    Then the interactive open uses supported Paseo tools only and respects policy and collisions
    And supported guidance names the Paseo code-mode namespace without shell or gateway workarounds
    And history opens inject nothing and no opening waits for an agent write or network refresh
    And p95 duration is below 250 ms and no hook reaches 30 seconds

  @PL-06 @FR-5.1 @FR-5.2 @J5 @legacy @paseo
  Scenario: Legacy wrapping is opt-in and separate from raw MCP
    Given a legacy deployment explicitly requests gateway wrapping for a provider supporting launchWrap
    When a new interactive agent opens
    Then the absolute verified wrapper uses the current zone with ephemeral credentials and no raw MCP injection
    And a permitted zone change affects newly opened sessions and an organizational lock prevents a forbidden change
    And missing required Codex routing support fails the open rather than launching unwrapped
    And optional raw MCP is eligible only on an unwrapped supported launch with an owner-only Unix socket and no conflict

  @PL-06 @FR-5.2 @J5 @legacy @external
  Scenario: Verify actual routing rather than an environment variable
    Given a supported legacy provider with required wrapping and an isolated gateway
    When an operator selects a permitted zone and opens a fresh session for a unique test prompt
    Then metering attributes the request to that wrapped session and the response matches the fixture
    And a forbidden route in the offline zone returns a denial without a direct inference retry

  @PL-07 @FR-5.3 @NFR-portability @paseo @visual
  Scenario: Surfaces reflect the same selected host, pending work and access limits
    Given a host with active inbound and outbound work, interrupted tasks and pending approvals
    When the user opens the sidebar, Overview, Teams, Machines, Settings, workspace panel and composer pill
    Then the same host's task links, provider, verified identity, health and blockers agree
    And users can edit a roster before saving, filter the delegation tree and dispatch separately after review
    And tool, plan, question, mode and other permission requests remain visible in their authorized context
    And host-backed choices retain saved entries, recovery rules and explicit tool names with validation before saving
    And host-scoped settings persist only non-secret endpoint, binary, service, project, provider, profile and applicable legacy policy choices
    And the client uses only host-supplied modules and themed native controls with zero DOM audit violations

  @PL-07 @FR-5.3 @legacy @paseo @visual
  Scenario: Legacy mesh consent is not app introduction
    Given an enrolled discovery-only candidate with verified labels and advertised services
    When the owner requests Connect and the other owner accepts the same trust level and selected projects
    Then text and the machine map distinguish a pulsing unconnected candidate, dotted pending link and solid bilaterally confirmed link
    And declined requests confer no access and matching Git remotes are preselected for sharing on acceptance
    And only shared projects allow the selected approval policy after fresh checks on both sides
    And Ask requires per-task review while an explicitly authorized legacy unattended launch uses Codex Full Access without another prompt
    And lowering trust, unsharing or disconnecting prevents the next privileged launch
    And native pairing is separate and the host status shows mode, available lock and provider counts, with mesh model counts only in mesh or both zones

  @PL-08 @FR-5.4 @paseo
  Scenario: A headless worker can start and stop without opening a UI
    Given an authorized Google task reaches a daemon before any UI or lifecycle hook
    When the worker lazily obtains local Paseo access and the caller subsequently cancels the agent
    Then the intended agent stops and is archived only when explicitly requested

  @PL-08 @FR-5.5 @FR-5.3 @platform
  Scenario: Install the standalone plugin outside the source tree
    Given a clean supported Paseo installation starting at version 0.21.3
    When installing the standalone package with its declared runtime entries and bundled or locked core
    Then the plugin reports running without workspace dependencies or undeclared root modules
    And the manifest specifies the supported minimum, English media and an overview without install commands or marketing
    And client type checking without the DOM library and runtime boundary audits pass

  @PL-09 @FR-6.1 @FR-6.2 @FR-6.3 @FR-6.4 @FR-6.5 @J4 @paseo @pairing
  Scenario Outline: Promote a verified peer only by separate native pairing policy
    Given native pairing defaults to off and no pairing offer appears in discovery
    When the owner enables <policy> and selects Pair Native Host for a permitted verified peer
    Then the authorized offer uses <route> and one registration pins the server identity to that peer's source key
    And native diffs, chat and terminals are available without replacing Google discovery or delegation
    And replaying registration by the same source key cannot duplicate the host
    And revoking native access leaves mesh membership unchanged
    Examples:
      | policy                                         | route                      |
      | approved direct access on a shared tailnet     | the configured Tailscale address |
      | approved relay with no available direct route  | a fresh E2EE relay offer   |

  @PL-09 @FR-6.1 @FR-6.2 @FR-6.3 @FR-6.4 @FR-7.3 @paseo
  Scenario: Never replace a pinned identity by inference
    Given a registration reports an unexpected identity
    When confirmation is absent, stale, replayed or for another offer or registration
    Then the registration is disabled and no identity is replaced without explicit approval of the exact pending pair
    And off or unauthorized requests obtain no offer and no public label or description contains credentials
    When the owner approves the exact current pending offer and registration and the new identity is verified
    Then only that approved registration may adopt the new pin and reuse of the confirmation is rejected

  @PL-10 @FR-7.2 @FR-7.3 @FR-7.4 @NFR-observability @core @external
  Scenario: Scope each Google task operation to its approved provider
    Given two providers advertise the same service and only the first is authorized for a task
    When the issuer confirms the first peer binding and issues a sealed credential for 1 to 300 seconds
    Then the second provider, unrelated services and expired uses are rejected and completion requests revocation
    And unconfirmed binding, invalid TTL, outside paths or disallowed providers and modes block dispatch
    And permission defaults require approval or explicit policy without automatic escalation
    And the audit records verified peer and available claims, target workspace and outcome without secrets

  @PL-10 @FR-7.4 @target @core
  Scenario: A task-wide lifetime is distinct from per-operation credential expiry
    Given the approved lifetime of the entire delegated task has elapsed
    When an agent attempts to continue the task with a fresh operation credential
    Then the task cannot continue past its limit and credential expiry alone is not accepted as proof of stopping

  @PL-11 @FR-7.5 @FR-8.1 @FR-8.2 @core @paseo @platform
  Scenario Outline: Doctor identifies setup failures without exposing credentials
    Given an operator is configuring the Google transport with <check>
    When the operator runs diagnostics in Settings
    Then the report identifies the failing step and how to correct it without disclosing secrets
    And credential installation and rotation keep private material in owner-only files outside settings, snippets, responses and logs
    Examples:
      | check                                                        |
      | missing or incompatible node or plugin version                |
      | wrong socket ownership or permissions                        |
      | invalid loopback mTLS certificate, ACL or API token setup    |
      | failed health, readiness, identity or peer evidence           |
      | mismatched static service type, loopback target or token path |
      | unavailable requested Tailscale or relay pairing              |

  @PL-11 @FR-7.5 @FR-8.1 @paseo
  Scenario: An empty verified catalog is healthy
    Given a ready authenticated node has no advertised peers
    When the operator generates and checks the matching static service configuration
    Then Doctor accepts the empty catalog and the distinct MCP and A2A loopback targets and token paths
    And no egress assignment or secret value appears in the generated YAML
