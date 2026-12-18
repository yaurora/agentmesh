import { useState } from "react";
import { SettingsAction, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import type { MeshSettings } from "../shared/settings";

export type Option = { label: string; value: string };
export const options = (ids: string[]): Option[] => [...new Set(ids)].map(value => ({ value, label: value }));

export function withSaved(items: Option[], values: string[]) {
  const known = new Set(items.map(item => item.value));
  return [...items, ...options(values.filter(value => value && !known.has(value)))
    .map(item => ({ ...item, label: item.label + " (saved)" }))];
}

export function MultiChoice({ label, items, selected, onChange, custom, customError, hint }: {
  label: string; items: Option[]; selected: string[]; onChange: (values: string[]) => void;
  custom?: RegExp | ((value: string) => boolean); customError?: string; hint: string;
}) {
  const [open, expand] = useState(false);
  const [search, filter] = useState("");
  const choices = withSaved(items, selected);
  const term = search.trim();
  const visible = choices.filter(item => [item.label, item.value].some(s => s.toLowerCase().includes(term.toLowerCase())));
  const summary = choices.filter(item => selected.includes(item.value)).map(item => item.label);
  const customValid = !custom ? false : typeof custom === "function" ? custom(term) : custom.test(term);
  return <>
    <SettingsAction label={label} actionLabel={open ? "Done" : "Choose"} hint={summary.length ? summary.join(", ") : hint}
      onPress={() => { filter(""); expand(!open); }} />
    {open && <>
      <SettingsInput label={"Search " + label.toLowerCase()} initialValue={search} onChangeText={filter}
        placeholder={custom ? "Search or add an exact name" : "Filter by name or ID"} />
      {visible.map(item => <SettingsSwitch key={item.value} label={item.label}
        hint={item.label === item.value ? undefined : item.value} value={selected.includes(item.value)}
        onValueChange={enabled => onChange(enabled ? [...selected, item.value] : selected.filter(id => id !== item.value))} />)}
      {custom && term && !choices.some(item => item.value === term)
        ? <SettingsAction label={term} actionLabel="Add" disabled={!customValid}
          error={customValid ? null : (customError ?? "Enter one valid name at a time.")}
          onPress={() => { if (!customValid) return; onChange([...selected, term]); }} />
        : !visible.length && <SettingsRow label="No matches" />}
    </>}
  </>;
}

type Grant = MeshSettings["recovery"][number];
export function RecoveryRules({ rules, peers, projects, change }: {
  rules: Grant[]; peers: Option[]; projects: Option[]; change: (rules: Grant[]) => void;
}) {
  const [generation, reset] = useState(0);
  return <>
    <SettingsRow label="Recovery permissions" hint="Choose a caller and project on the worker. Add a matching rule on the caller for storage and restore. Sharing a project alone never permits export." />
    {rules.map((rule, index) => {
      const update = (patch: Partial<Grant>) => change(rules.map((row, i) => index === i ? { ...row, ...patch } : row));
      return <SettingsCardRule key={generation + ":" + index} rule={rule} peers={peers} projects={projects} update={update}
        remove={() => { reset(generation + 1); change(rules.filter((_, i) => i !== index)); }} />;
    })}
    <SettingsAction label="Allow recovery" actionLabel="Add rule" disabled={rules.length >= 64}
      onPress={() => change([...rules, { peerId: "", projectId: "", repositoryId: "", mode: "local" }])} />
  </>;
}

function SettingsCardRule({ rule, peers, projects, update, remove }: {
  rule: Grant; peers: Option[]; projects: Option[]; update: (patch: Partial<Grant>) => void; remove: () => void;
}) {
  return <>
    <SettingsSelect label="Machine" value={rule.peerId} options={[{ value: "", label: "Choose machine" }, ...withSaved(peers, [rule.peerId])]}
      onValueChange={peerId => update({ peerId })} />
    <SettingsSelect label="Project" value={rule.projectId} options={[{ value: "", label: "Choose project" }, ...withSaved(projects, [rule.projectId])]}
      onValueChange={projectId => update({ projectId })} />
    <SettingsInput label="Repository ID" initialValue={rule.repositoryId} hint="Use the same identifier on both machines."
      error={/^[\w.-]+$/.test(rule.repositoryId) ? null : "Enter a repository ID using letters, digits, periods, underscores or hyphens."}
      onChangeText={repositoryId => update({ repositoryId: repositoryId.trim() })} />
    <SettingsSelect label="Handoff storage" hint="Local keeps changes on the worker. Portable permits export, storage and restore with matching repository grants." value={rule.mode} options={[{ value: "local", label: "Local only" },
      { value: "portable", label: "Allow source transfer" }]} onValueChange={mode => update({ mode })} />
    <SettingsAction label="Recovery rule" actionLabel="Remove" onPress={remove} />
  </>;
}

type Coordination = NonNullable<MeshSettings["coordination"]>;
export function CoordinationRules({ policy, peers, local, projects, change }: {
  policy: Coordination; peers: Option[]; local: string; projects: Option[];
  change: (policy: Coordination) => void;
}) {
  const [generation, bump] = useState(0);
  const machines = [{ value: "", label: "Choose machine" },
    ...(local ? [{ value: local, label: "This machine · " + local }] : []), ...peers];
  return <>
    <SettingsRow label="Protected projects"
      hint="Choose one authority for all participants. Give each clone of the same repository the same ID. Unmapped requests on participating workers are denied. Only map trusted workers." />
    <SettingsSelect label="Reservation authority" value={policy.authority} options={withSaved(machines, [policy.authority])}
      onValueChange={authority => change({ ...policy, authority })} />
    {policy.projects.map((rule, index) => {
      const update = (patch: Partial<typeof rule>) => change({ ...policy, projects: policy.projects.map((p,i) =>
        i === index ? { ...p, ...patch } : p) });
      return <Mapping key={generation + ":" + index} {...{ rule, update, machines, local, projects }}
        remove={() => { bump(generation + 1); change({ ...policy, projects: policy.projects.filter((_,i) => i !== index) }); }} />;
    })}
    <SettingsAction label="Another clone" actionLabel="Add project" disabled={policy.projects.length >= 256}
      onPress={() => change({ ...policy, projects: [...policy.projects, { peerId: "", projectId: "", repositoryId: "" }] })} />
  </>;
}

function Mapping({ rule, update, machines, local, projects, remove }: {
  rule: Coordination["projects"][number]; update: (patch: Partial<Coordination["projects"][number]>) => void;
  machines: Option[]; local: string; projects: Option[]; remove: () => void;
}) {
  return <>
    <SettingsSelect label="Worker" value={rule.peerId} options={withSaved(machines, [rule.peerId])}
      onValueChange={peerId => update({ peerId, projectId: "" })} />
    {rule.peerId === local && local ? <SettingsSelect label="Local project" value={rule.projectId}
      options={[{ label: "Choose project", value: "" }, ...withSaved(projects, [rule.projectId])]}
      onValueChange={projectId => update({ projectId })} /> :
      <SettingsInput key={rule.peerId} label="Worker project ID" initialValue={rule.projectId}
        hint="Use the project ID approved by the worker owner." onChangeText={projectId => update({ projectId: projectId.trim() })} />}
    <SettingsInput label="Shared repository ID" initialValue={rule.repositoryId}
      onChangeText={repositoryId => update({ repositoryId: repositoryId.trim() })} />
    <SettingsAction label="Clone mapping" actionLabel="Remove" onPress={remove} />
  </>;
}
