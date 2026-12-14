import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { type MissingWorkspaceState, useCanMoveThreadWorkspace } from "./useThreadWorkspace.ts";

export function MissingWorkspaceCard(props: {
  readonly thread: EnvironmentThreadShell;
  readonly workspace: MissingWorkspaceState;
}) {
  const { thread, workspace } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const permitted = useCanMoveThreadWorkspace(thread.environmentId);
  const canMove =
    permitted &&
    thread.archivedAt === null &&
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff);

  return (
    <View
      layout={{ gap: 8, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.warningBorder,
        cornerRadius: 16,
      }}
    >
      <Text fontSize={14} fontWeight="semibold" color={theme.warningForeground}>
        {m(msg("Workspace folder missing"))}
      </Text>
      <Text fontSize={12} color={theme.warningForeground} numberOfLines={0}>
        {workspace.path}
      </Text>
      {canMove ? (
        <Button
          label={
            workspace.changeProject ? m(msg("Change project folder")) : m(msg("Choose folder"))
          }
          fullWidth
          onPress={() =>
            navigation.push("ThreadWorkspaceFolder", {
              environmentId: thread.environmentId,
              threadId: thread.id,
              mode: workspace.changeProject ? "project-directory" : "directory",
            })
          }
        />
      ) : null}
      <Button
        label={workspace.checking ? m(msg("Checking…")) : m(msg("Check again"))}
        disabled={workspace.checking}
        compact
        onPress={workspace.check}
      />
    </View>
  );
}
