import { useAtomValue } from "@effect/atom-react";
import { resolveModelSwitchChange } from "@t3tools/client-runtime/model-switch";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import {
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2ModelSwitch,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Shimmer } from "../../ui/Shimmer.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MACHINE_SYMBOLS } from "../settings/EnvironmentRows.tsx";

const DIVIDER_LABEL = { flexShrink: 1 } as const;

/** A divider's label; while active it shimmers in medium weight, like apps/mobile's. */
export function ContextDividerLabel(props: {
  readonly label: string;
  readonly color: string;
  readonly active: boolean;
}) {
  const theme = useTheme();
  if (!props.active) {
    return (
      <Text fontSize={12} color={props.color} numberOfLines={2} layout={DIVIDER_LABEL}>
        {props.label}
      </Text>
    );
  }
  const copy = (color: string) => (
    <Text fontSize={12} fontWeight="medium" color={color} numberOfLines={1} layout={DIVIDER_LABEL}>
      {props.label}
    </Text>
  );
  return <Shimmer active base={copy(theme.muted)} highlight={copy(theme.foreground)} />;
}

/** Shared horizontal rule divider with optional icon, label, and detail row. */
export function ThreadContextDivider(props: {
  readonly label: string;
  readonly icon?: string;
  readonly failed?: boolean;
  readonly active?: boolean;
  readonly children?: ReactNode;
}) {
  const theme = useTheme();
  const color = props.failed ? theme.danger : theme.muted;
  return (
    <View
      layout={{
        gap: 4,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View layout={{ flex: 1, height: 1 }} style={{ background: theme.separator }} />
        {props.icon === undefined ? null : (
          <Icon name={props.icon} size={12} color={theme.iconSubtle} />
        )}
        <ContextDividerLabel label={props.label} color={color} active={props.active === true} />
        <View layout={{ flex: 1, height: 1 }} style={{ background: theme.separator }} />
      </View>
      {props.children === undefined ? null : (
        <View layout={{ alignItems: "center" }}>{props.children}</View>
      )}
    </View>
  );
}

/** Where a thread that moved from another machine picks up; what is above it happened there. */
export function ThreadMovedDivider(props: {
  readonly fromEnvironmentId: EnvironmentId | undefined;
  readonly toEnvironmentId: EnvironmentId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const from =
    props.fromEnvironmentId === undefined ? undefined : presentations.get(props.fromEnvironmentId);
  const to = presentations.get(props.toEnvironmentId);
  const endpoint = (entry: NonNullable<typeof from>) => (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
      <Icon
        name={MACHINE_SYMBOLS[resolveEnvironmentMachineKind(entry.serverConfig)]}
        size={12}
        color={theme.muted}
      />
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
      >
        {entry.entry.target.label}
      </Text>
    </View>
  );
  const arrives = to !== undefined && props.toEnvironmentId !== props.fromEnvironmentId ? to : null;
  return (
    <View layout={{ paddingTop: 12 }}>
      <ThreadContextDivider
        icon="arrow.up.right"
        label={
          from !== undefined && arrives === null
            ? m(msg("Thread moved from"))
            : m(msg("Thread moved"))
        }
      >
        <View
          layout={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
          }}
        >
          {from === undefined ? (
            <Text fontSize={12} color={theme.muted}>
              {m(msg("from another machine"))}
            </Text>
          ) : (
            endpoint(from)
          )}
          {arrives !== null ? (
            <>
              <Icon name="arrow.right" size={12} color={theme.iconSubtle} />
              {endpoint(arrives)}
            </>
          ) : null}
        </View>
      </ThreadContextDivider>
    </View>
  );
}

/** A same-harness model or effort change. Shows only what changed. */
export function ThreadModelSwitchDivider(props: {
  readonly environmentId: EnvironmentId;
  readonly modelSwitch: OrchestrationV2ModelSwitch;
}) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const change = resolveModelSwitchChange(props.modelSwitch, providers);
  if (change === null) return null;
  const describe = (selection: ModelSelection, effort: string | undefined) => {
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    const model = provider?.models.find((candidate) => candidate.slug === selection.model);
    const modelName =
      (model ? resolveModelShortName(model, provider?.driver) : undefined) ??
      model?.name ??
      selection.model;
    return [change.modelChanged ? modelName : null, effort].filter(Boolean).join(" ");
  };
  const { from, to } = props.modelSwitch;
  return (
    <ThreadContextDivider
      label={`${describe(from, change.effort?.from)} → ${describe(to, change.effort?.to)}`}
    />
  );
}
