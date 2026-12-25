import { useEffect, useRef, useState } from "react";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, copyText } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import {
  transferConfigRpc,
  transferTestTunnelRpc,
  transferTunnelSetupRpc,
  type TransferTransportMode,
  type TransferTunnelProtocol,
  type TunnelSetupStatus,
} from "../shared/transfer";
import type { Theme } from "./pulse";

function modeLabel(mode: TunnelSetupStatus["effectiveMode"]): string {
  if (mode === "managed-named") return "Managed Named Tunnel";
  if (mode === "external-named") return "External Named Tunnel";
  return "Quick Tunnel";
}

function binaryLabel(status: TunnelSetupStatus): string {
  const ver = status.binaryVersion ? ` · v${status.binaryVersion}` : "";
  if (status.binarySource === "system") return `Ready (system${ver})`;
  if (status.binarySource === "plugin") return `Ready (plugin-managed${ver})`;
  return "Not installed";
}

export function TransportTunnelSettingsPanel({
  theme,
  compact = false,
}: {
  theme: Theme;
  compact?: boolean;
}) {
  const setupCall = useRpc(transferTunnelSetupRpc);
  const configCall = useRpc(transferConfigRpc);
  const testCall = useRpc(transferTestTunnelRpc);

  const [status, setStatus] = useState<TunnelSetupStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [setupMsg, setSetupMsg] = useState("");
  const [setupError, setSetupError] = useState("");

  const [provisionHost, setProvisionHost] = useState("");
  const [provisionName, setProvisionName] = useState("agentmesh-xfer");
  const [overwriteDns, setOverwriteDns] = useState(false);

  const [transportMode, setTransportMode] = useState<TransferTransportMode>("auto");
  const [tunnelEnabled, setTunnelEnabled] = useState(true);
  const [tunnelProtocol, setTunnelProtocol] = useState<TransferTunnelProtocol>("http2");
  const [manualName, setManualName] = useState("");
  const [manualHost, setManualHost] = useState("");
  const [relayUrl, setRelayUrl] = useState("");
  const [directTimeoutMs, setDirectTimeoutMs] = useState("1500");
  const [policyMsg, setPolicyMsg] = useState("");
  const [policyError, setPolicyError] = useState("");
  const [showCliGuide, setShowCliGuide] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const syncedFromConfig = useRef(false);

  function applyStatus(next: TunnelSetupStatus, syncForm = false) {
    setStatus(next);
    if (syncForm || !syncedFromConfig.current) {
      syncedFromConfig.current = true;
      setTransportMode(next.config.transportMode);
      setTunnelEnabled(next.config.tunnelEnabled);
      setTunnelProtocol(next.config.tunnelProtocol);
      setManualName(next.config.tunnelName ?? "");
      setManualHost(next.config.tunnelHostname ?? "");
      setRelayUrl(next.config.relayUrl);
      setDirectTimeoutMs(String(next.config.directTimeoutMs));
      if (!provisionHost && next.config.tunnelHostname) {
        setProvisionHost(next.config.tunnelHostname);
      }
      if (next.config.tunnelName) {
        setProvisionName(next.config.tunnelName);
      }
    }
  }

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    void setupCall({ action: "status" }).then(res => {
      if (!mounted) return;
      if (res.ok) {
        applyStatus(res.status, true);
      } else {
        setSetupError(res.reason);
      }
    }).catch(() => {
      if (mounted) setSetupError("Could not load transport settings.");
    }).finally(() => {
      if (mounted) setLoading(false);
    });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (status?.managedAuthStatus !== "pending") return;
    const id = setInterval(() => {
      void setupCall({ action: "status" }).then(res => {
        if (res.ok) applyStatus(res.status, false);
      }).catch(() => {});
    }, 2000);
    return () => clearInterval(id);
  }, [status?.managedAuthStatus]);

  async function runSetup(
    key: string,
    payload: Parameters<typeof setupCall>[0],
    syncForm = false,
  ) {
    setBusyAction(key);
    setSetupError("");
    setSetupMsg("");
    try {
      const res = await setupCall(payload);
      if (res.ok) {
        applyStatus(res.status, syncForm);
        if (res.message) setSetupMsg(res.message);
      } else {
        if (res.status) applyStatus(res.status, false);
        setSetupError(res.reason);
      }
    } catch {
      setSetupError("Setup action failed.");
    } finally {
      setBusyAction(null);
    }
  }

  async function savePolicy() {
    setBusyAction("save-policy");
    setPolicyError("");
    setPolicyMsg("");
    const parsedTimeout = Number(directTimeoutMs);
    if (!Number.isInteger(parsedTimeout) || parsedTimeout < 300 || parsedTimeout > 15_000) {
      setBusyAction(null);
      setPolicyError("Direct timeout must be between 300 and 15000 ms.");
      return;
    }
    const trimmedName = manualName.trim();
    const trimmedHost = manualHost.trim();
    if ((trimmedName.length > 0) !== (trimmedHost.length > 0)) {
      setBusyAction(null);
      setPolicyError("Named tunnel requires both name and hostname (leave both blank for Quick Tunnel).");
      return;
    }
    try {
      const res = await configCall({
        action: "set",
        patch: {
          transportMode,
          tunnelEnabled,
          tunnelProtocol,
          relayUrl: relayUrl.trim(),
          directTimeoutMs: parsedTimeout,
          tunnelName: trimmedName || null,
          tunnelHostname: trimmedHost || null,
        },
      });
      if (!res.ok) {
        setPolicyError(res.reason);
        return;
      }
      setPolicyMsg("Saved.");
      const refreshed = await setupCall({ action: "status" }).catch(() => null);
      if (refreshed && refreshed.ok) applyStatus(refreshed.status, true);
    } catch {
      setPolicyError("Failed to save transport policy.");
    } finally {
      setBusyAction(null);
    }
  }

  async function runTestTunnel() {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testCall({});
      if (res.ok) {
        setTestResult({
          ok: true,
          text: `OK · ${modeLabel(res.mode)} (${res.protocol}) · ${res.elapsedMs} ms — ${res.summary}`,
        });
      } else {
        setTestResult({
          ok: false,
          text: `${res.errorCode} · ${res.elapsedMs} ms — ${res.summary}`,
        });
      }
    } catch {
      setTestResult({ ok: false, text: "Tunnel self-test request failed." });
    } finally {
      setTesting(false);
    }
  }

  async function copyValue(key: string, text: string) {
    try {
      await copyText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(cur => (cur === key ? null : cur)), 1500);
    } catch {
      // Clipboard may be unavailable in test environments.
    }
  }

  const { colors, fontSize } = theme;
  const sm = fontSize?.sm ?? 12;
  const xs = Math.max(10, sm - 1);

  const cardStyle = {
    gap: 8,
    padding: compact ? 10 : 12,
    borderRadius: 12,
    backgroundColor: colors.surface0,
    borderWidth: 1,
    borderColor: colors.border,
  };

  const inputStyle = {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    color: colors.foreground,
    fontSize: sm,
    backgroundColor: colors.surface1,
  };

  const chipStyle = (active: boolean) => ({
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: 999,
    justifyContent: "center" as const,
    backgroundColor: active ? colors.surface2 : colors.surface1,
    borderWidth: 1,
    borderColor: active ? colors.accent : colors.border,
  });

  const actionBtnStyle = (primary = false, disabled = false) => ({
    minHeight: 30,
    paddingHorizontal: 12,
    borderRadius: 8,
    justifyContent: "center" as const,
    backgroundColor: primary ? colors.accent : colors.surface2,
    borderWidth: primary ? 0 : 1,
    borderColor: colors.border,
    opacity: disabled ? 0.6 : 1,
  });

  const cliHost = (provisionHost || manualHost || "xfer.example.com").trim();
  const cliName = (provisionName || manualName || "agentmesh-xfer").trim();
  const cliCommands = [
    ["login", "cloudflared tunnel login"],
    ["create", `cloudflared tunnel create ${cliName}`],
    ["dns", `cloudflared tunnel route dns ${cliName} ${cliHost}`],
  ] as const;

  if (loading && !status) {
    return (
      <View style={cardStyle}>
        <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>Loading transport settings…</Text>
      </View>
    );
  }

  return (
    <View style={{ gap: 10 }}>
      <View style={cardStyle}>
        <Text style={{ fontSize: xs, fontWeight: "700", color: colors.foregroundMuted, letterSpacing: 0.4 }}>
          ENVIRONMENT & BINARY
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <Text style={{ fontSize: sm, color: colors.foreground }}>
            cloudflared: {status ? binaryLabel(status) : "Unknown"}
          </Text>
          {status && (
            <Text style={{ fontSize: xs, fontWeight: "700", color: colors.accent }}>
              {modeLabel(status.effectiveMode)}
            </Text>
          )}
        </View>
        <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>
          No pure-JS SDK exists for Cloudflare Tunnel; agentmesh uses the official Go binary on the coordinator host only (remote peers need zero extra binaries).
        </Text>
        {status?.externalCloudflaredDetected && (
          <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>
            Existing ~/.cloudflared/ login detected (left untouched).
          </Text>
        )}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {status?.binarySource === "none" && status.canInstallBinary && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Download cloudflared"
              disabled={busyAction !== null}
              onPress={() => void runSetup("install", { action: "install-binary" })}
              style={actionBtnStyle(true, busyAction !== null)}
            >
              <Text style={{ fontSize: xs, fontWeight: "700", color: colors.surface0 }}>
                {busyAction === "install" ? "Downloading…" : "Download cloudflared"}
              </Text>
            </Pressable>
          )}
          {status?.binarySource === "plugin" && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Remove managed binary"
              disabled={busyAction !== null}
              onPress={() => void runSetup("remove", { action: "remove-binary" })}
              style={actionBtnStyle(false, busyAction !== null)}
            >
              <Text style={{ fontSize: xs, color: colors.statusDanger, fontWeight: "600" }}>
                Remove managed binary
              </Text>
            </Pressable>
          )}
        </View>
      </View>

      <View style={cardStyle}>
        <Text style={{ fontSize: xs, fontWeight: "700", color: colors.foregroundMuted, letterSpacing: 0.4 }}>
          CLOUDFLARE ACCOUNT & NAMED TUNNEL (ISOLATED)
        </Text>
        <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>
          Credentials stay isolated in agentmesh-v2/cf-home — your ~/.cloudflared/ is never modified.
        </Text>
        {!status?.managedCertPresent ? (
          <View style={{ gap: 8 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Authorize Cloudflare"
                disabled={busyAction !== null || status?.binarySource === "none"}
                onPress={() => void runSetup("start-auth", { action: "start-auth" })}
                style={actionBtnStyle(true, busyAction !== null || status?.binarySource === "none")}
              >
                <Text style={{ fontSize: xs, fontWeight: "700", color: colors.surface0 }}>
                  {busyAction === "start-auth" ? "Starting…" : "Authorize Cloudflare"}
                </Text>
              </Pressable>
              {status?.managedAuthStatus === "pending" && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel auth"
                  disabled={busyAction !== null}
                  onPress={() => void runSetup("cancel-auth", { action: "cancel-auth" })}
                  style={actionBtnStyle(false, busyAction !== null)}
                >
                  <Text style={{ fontSize: xs, color: colors.statusDanger, fontWeight: "600" }}>Cancel auth</Text>
                </Pressable>
              )}
            </View>
            {status?.managedAuthStatus === "pending" && (
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: xs, color: colors.accent }}>
                  Waiting for browser authorization…
                </Text>
                {status.authUrl && (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: "monospace", fontSize: xs, color: colors.foregroundMuted }}>
                      {status.authUrl}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Copy auth link"
                      onPress={() => void copyValue("auth", status.authUrl!)}
                      style={actionBtnStyle(false)}
                    >
                      <Text style={{ fontSize: xs, color: colors.foreground, fontWeight: "600" }}>
                        {copiedKey === "auth" ? "Copied" : "Copy auth link"}
                      </Text>
                    </Pressable>
                  </View>
                )}
              </View>
            )}
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            <Text style={{ fontSize: xs, fontWeight: "700", color: colors.statusSuccess }}>
              Cloudflare authorized ✓
            </Text>
            <TextInput
              accessibilityLabel="Tunnel subdomain"
              value={provisionHost}
              onChangeText={setProvisionHost}
              placeholder="Subdomain (e.g. xfer.example.com)"
              placeholderTextColor={colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={inputStyle}
            />
            <TextInput
              accessibilityLabel="Tunnel name"
              value={provisionName}
              onChangeText={setProvisionName}
              placeholder="Tunnel name (default: agentmesh-xfer)"
              placeholderTextColor={colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={inputStyle}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Overwrite existing DNS record"
              accessibilityState={{ checked: overwriteDns }}
              onPress={() => setOverwriteDns(!overwriteDns)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
            >
              <View style={{
                width: 16,
                height: 16,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: overwriteDns ? colors.accent : colors.border,
                backgroundColor: overwriteDns ? colors.accent : colors.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}>
                {overwriteDns && <Icon name="Check" size={11} color={colors.surface0} />}
              </View>
              <Text style={{ fontSize: xs, color: colors.foreground }}>Overwrite existing DNS record</Text>
            </Pressable>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Create and bind tunnel"
                disabled={busyAction !== null || !provisionHost.trim()}
                onPress={() => void runSetup("provision", {
                  action: "provision",
                  tunnelHostname: provisionHost.trim(),
                  tunnelName: provisionName.trim() || "agentmesh-xfer",
                  overwriteDns,
                }, true)}
                style={actionBtnStyle(true, busyAction !== null || !provisionHost.trim())}
              >
                <Text style={{ fontSize: xs, fontWeight: "700", color: colors.surface0 }}>
                  {busyAction === "provision" ? "Provisioning…" : "Create & bind tunnel"}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Disconnect Cloudflare"
                disabled={busyAction !== null}
                onPress={() => void runSetup("disconnect", { action: "disconnect" }, true)}
                style={actionBtnStyle(false, busyAction !== null)}
              >
                <Text style={{ fontSize: xs, color: colors.statusDanger, fontWeight: "600" }}>
                  Disconnect Cloudflare
                </Text>
              </Pressable>
            </View>
          </View>
        )}
        {setupError ? <Text style={{ fontSize: xs, color: colors.statusDanger }}>{setupError}</Text> : null}
        {setupMsg ? <Text style={{ fontSize: xs, color: colors.statusSuccess }}>{setupMsg}</Text> : null}
      </View>

      <View style={cardStyle}>
        <Text style={{ fontSize: xs, fontWeight: "700", color: colors.foregroundMuted, letterSpacing: 0.4 }}>
          CONNECTION SELF-TEST
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Test tunnel"
            disabled={testing}
            onPress={() => void runTestTunnel()}
            style={actionBtnStyle(false, testing)}
          >
            <Text style={{ fontSize: xs, fontWeight: "700", color: colors.foreground }}>
              {testing ? "Testing…" : "Test tunnel"}
            </Text>
          </Pressable>
          {testResult && (
            <Text style={{ fontSize: xs, color: testResult.ok ? colors.statusSuccess : colors.statusDanger, flexShrink: 1 }}>
              {testResult.text}
            </Text>
          )}
        </View>
      </View>

      <View style={cardStyle}>
        <Text style={{ fontSize: xs, fontWeight: "700", color: colors.foregroundMuted, letterSpacing: 0.4 }}>
          TRANSPORT & RELAY POLICY
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {([
            ["auto", "Auto"],
            ["tunnel-only", "Tunnel only"],
            ["relay-only", "Relay only"],
            ["direct-only", "Direct only"],
          ] as const).map(([id, label]) => {
            const active = transportMode === id;
            return (
              <Pressable
                key={id}
                accessibilityRole="button"
                accessibilityLabel={`Default transport ${label}`}
                accessibilityState={{ selected: active }}
                onPress={() => setTransportMode(id)}
                style={chipStyle(active)}
              >
                <Text style={{ fontSize: xs, color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "700" : "500" }}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Enable cloudflared tunnel fallback"
          accessibilityState={{ checked: tunnelEnabled }}
          onPress={() => setTunnelEnabled(!tunnelEnabled)}
          style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
        >
          <View style={{
            width: 16,
            height: 16,
            borderRadius: 4,
            borderWidth: 1,
            borderColor: tunnelEnabled ? colors.accent : colors.border,
            backgroundColor: tunnelEnabled ? colors.accent : colors.surface1,
            alignItems: "center",
            justifyContent: "center",
          }}>
            {tunnelEnabled && <Icon name="Check" size={11} color={colors.surface0} />}
          </View>
          <Text style={{ fontSize: xs, color: colors.foreground }}>
            Enable cloudflared tunnel fallback (--protocol http2)
          </Text>
        </Pressable>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {([
            ["http2", "HTTP/2 (recommended)"],
            ["auto", "Auto"],
          ] as const).map(([id, label]) => {
            const active = tunnelProtocol === id;
            return (
              <Pressable
                key={id}
                accessibilityRole="button"
                accessibilityLabel={`Tunnel protocol ${label}`}
                accessibilityState={{ selected: active }}
                onPress={() => setTunnelProtocol(id)}
                style={chipStyle(active)}
              >
                <Text style={{ fontSize: xs, color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "700" : "500" }}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <TextInput
          accessibilityLabel="Named tunnel name"
          value={manualName}
          onChangeText={setManualName}
          placeholder="Named tunnel name (optional; blank = Quick Tunnel)"
          placeholderTextColor={colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={inputStyle}
        />
        <TextInput
          accessibilityLabel="Named tunnel hostname"
          value={manualHost}
          onChangeText={setManualHost}
          placeholder="Named tunnel hostname (optional, e.g. xfer.example.com)"
          placeholderTextColor={colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={inputStyle}
        />
        <TextInput
          accessibilityLabel="Relay URL"
          value={relayUrl}
          onChangeText={setRelayUrl}
          placeholder="wss://relay.paseo.sh/ws"
          placeholderTextColor={colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={inputStyle}
        />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ fontSize: xs, color: colors.foregroundMuted }}>Direct timeout (ms):</Text>
          <TextInput
            accessibilityLabel="Direct timeout ms"
            value={directTimeoutMs}
            onChangeText={setDirectTimeoutMs}
            style={{ ...inputStyle, width: 90 }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save transfer config"
            disabled={busyAction !== null}
            onPress={() => void savePolicy()}
            style={actionBtnStyle(true, busyAction !== null)}
          >
            <Text style={{ fontSize: xs, fontWeight: "700", color: colors.surface0 }}>Save policy</Text>
          </Pressable>
        </View>
        {policyError ? <Text style={{ fontSize: xs, color: colors.statusDanger }}>{policyError}</Text> : null}
        {policyMsg ? <Text style={{ fontSize: xs, color: colors.statusSuccess }}>{policyMsg}</Text> : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Toggle manual CLI commands"
          accessibilityState={{ expanded: showCliGuide }}
          onPress={() => setShowCliGuide(!showCliGuide)}
          style={{ paddingTop: 4 }}
        >
          <Text style={{ fontSize: xs, fontWeight: "600", color: colors.foregroundMuted }}>
            {showCliGuide ? "▾ Manual CLI commands" : "▸ Manual CLI commands"}
          </Text>
        </Pressable>
        {showCliGuide && (
          <View style={{ gap: 6 }}>
            {cliCommands.map(([key, cmd]) => (
              <View key={key} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: "monospace", fontSize: xs, color: colors.foreground }}>
                  {cmd}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Copy ${key} command`}
                  onPress={() => void copyValue(key, cmd)}
                  style={actionBtnStyle(false)}
                >
                  <Text style={{ fontSize: xs, color: colors.foreground }}>
                    {copiedKey === key ? "Copied" : "Copy"}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        )}
      </View>
    </View>
  );
}

export function AgentMeshSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { colors, fontSize } = theme;
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 14 : 24, gap: 14 }}>
      <View style={{ gap: 4 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: fontSize?.xl ?? 20, fontWeight: "700" }}>
          Agent Mesh · Transport & Tunnel
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 }}>
          Configure ephemeral cloudflared E2EE WebSocket tunnels, isolated Cloudflare authorization, and fallback relay policy.
        </Text>
      </View>
      <TransportTunnelSettingsPanel theme={theme} compact={layout.compact} />
    </ScrollView>
  );
}
