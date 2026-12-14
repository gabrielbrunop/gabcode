import { StackActions, useNavigation } from "@react-navigation/native";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useCanMoveThreadWorkspace, type useMissingWorkspace } from "./useThreadWorkspace";

export function MissingWorkspaceCard({
  thread,
  workspace,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly workspace: NonNullable<ReturnType<typeof useMissingWorkspace>>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const permitted = useCanMoveThreadWorkspace(thread.environmentId);
  const canMove =
    permitted &&
    thread.archivedAt === null &&
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff);

  return (
    <View className="mb-2 gap-2 rounded-2xl border border-warning-border bg-warning p-3">
      <Text accessibilityRole="alert" className="font-t3-medium text-warning-foreground">
        <T>Workspace folder missing</T>
      </Text>
      <Text className="font-mono text-xs text-warning-foreground">{workspace.path}</Text>
      {canMove ? (
        <Button
          label={workspace.changeProject ? gt`Change project folder` : gt`Choose folder`}
          onPress={() =>
            navigation.dispatch(
              StackActions.push("ThreadWorkspaceFolder", {
                environmentId: thread.environmentId,
                threadId: thread.id,
                mode: workspace.changeProject ? "project-directory" : "directory",
              }),
            )
          }
        />
      ) : null}
      <Button
        label={workspace.checking ? gt`Checking…` : gt`Check again`}
        disabled={workspace.checking}
        tone="text"
        onPress={workspace.check}
      />
    </View>
  );
}
