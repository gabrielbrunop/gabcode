import { useAtomValue } from "@effect/atom-react";
import { resolveModelSwitchChange } from "@t3tools/client-runtime/model-switch";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import type { EnvironmentId, ModelSelection, OrchestrationV2ModelSwitch } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View, type ColorValue } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { ThreadContextDivider } from "./thread-context-divider";

/**
 * Where a thread that moved from another machine picks up; what is above it happened there.
 */
export function ThreadMovedDivider(props: {
  fromEnvironmentId: EnvironmentId | undefined;
  toEnvironmentId: EnvironmentId;
  iconColor: ColorValue;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const find = (id: EnvironmentId | undefined) =>
    environments.find((environment) => environment.environmentId === id);
  const from = find(props.fromEnvironmentId);
  const to = find(props.toEnvironmentId);
  const endpoint = (environment: NonNullable<typeof from>) => (
    <View className="max-w-full flex-row items-center gap-1.5">
      <EnvironmentMachineSymbol
        kind={resolveEnvironmentMachineKind(environment.serverConfig)}
        size={12}
        tintColorClassName="accent-foreground-muted"
      />
      <Text numberOfLines={1} className="shrink font-t3-medium text-xs text-foreground-muted">
        {environment.label}
      </Text>
    </View>
  );
  const arrives = to !== undefined && to.environmentId !== from?.environmentId ? to : null;
  return (
    // Imported messages above have no footer row, so the divider brings its own space.
    <View className="mt-3">
      <ThreadContextDivider
        icon="arrow.up.right"
        iconColor={props.iconColor}
        label={from !== undefined && arrives === null ? gt`Thread moved from` : gt`Thread moved`}
      >
        <View className="flex-row flex-wrap items-center justify-center gap-1.5">
          {from === undefined ? (
            <Text className="text-xs text-foreground-muted">{gt`from another machine`}</Text>
          ) : (
            endpoint(from)
          )}
          {arrives !== null ? (
            <>
              <SymbolView name="arrow.right" size={12} tintColor={props.iconColor} />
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
  environmentId: EnvironmentId;
  modelSwitch: OrchestrationV2ModelSwitch;
  iconColor: ColorValue;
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
      iconColor={props.iconColor}
    />
  );
}
