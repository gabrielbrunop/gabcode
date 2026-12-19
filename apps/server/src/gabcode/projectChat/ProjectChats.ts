import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ProviderInstanceId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Memory from "../memory/Memory.ts";

/** The title a project chat starts with; the owner can rename it like any thread. */
export const PROJECT_CHAT_TITLE = "Project chat";

/**
 * Every project has its chat from the moment it exists, so all other threads in it are its
 * workers. Scratch has none: each scratch thread is a conversation of its own.
 */
export class ProjectChats extends Context.Service<
  ProjectChats,
  {
    /** The project's chat, created now if it has none; none for scratch, archived or gone. */
    readonly ensure: (projectId: ProjectId) => Effect.Effect<ThreadId | undefined>;
    /** Gives every project its chat, then each project created later. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/gabcode/projectChat/ProjectChats") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const memory = yield* Memory.Memory;
  const launcher = yield* ThreadLaunch.ThreadLaunchService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const locks = yield* KeyedLock.make<ProjectId>();
  const random = yield* SecureRandom.SecureRandom;

  const launchChat = Effect.fn("ProjectChats.launchChat")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId).pipe(Effect.map(Option.getOrUndefined));
    if (project === undefined) return undefined;
    const { settings } = resolveProjectSettings(
      yield* serverSettings.getSettings,
      projectId,
      project,
    );
    const launched = yield* launcher.launch({
      commandId: CommandId.make(`project-chat:${projectId}:${yield* random.uuidV4()}`),
      projectId,
      title: PROJECT_CHAT_TITLE,
      modelSelection: settings.defaultModelSelection ?? {
        instanceId: ProviderInstanceId.make("codex"),
        model: DEFAULT_MODEL,
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: settings.defaultRuntimeMode,
      workspaceStrategy: { type: "root" },
      createdBy: "system",
      creationSource: "server",
    });
    yield* memory.adoptAsMain(launched.threadId);
    return launched.threadId;
  });

  const ensure: ProjectChats["Service"]["ensure"] = (projectId) =>
    locks
      .withLock(
        projectId,
        Effect.gen(function* () {
          const project = yield* projects
            .getById(projectId)
            .pipe(Effect.map(Option.getOrUndefined));
          if (project === undefined || project.archivedAt != null) return undefined;
          if (yield* folders.isScratchProject(projectId)) return undefined;
          const recorded = yield* memory.chatOf(projectId);
          const current = recorded === undefined ? null : yield* projections.findThread(recorded);
          const alive = current !== null && current.deletedAt === null;
          const chat = alive ? recorded : yield* launchChat(projectId);
          if (chat === undefined) return undefined;
          // The project shows its chat at once, before anyone has written in it.
          if (project.mainThreadId !== chat) {
            yield* projects.setMainThread({ projectId, threadId: chat });
          }
          return chat;
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("giving a project its chat failed", { projectId, cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      );

  const start: ProjectChats["Service"]["start"] = Effect.fn("ProjectChats.start")(function* () {
    // Subscribe before the sweep so a project created meanwhile is not missed.
    yield* forkParked(Stream.runForEach(projects.changed, (projectId) => ensure(projectId)));
    const snapshot = yield* projects.snapshot.pipe(Effect.option);
    if (Option.isNone(snapshot)) return;
    for (const project of snapshot.value.projects) {
      yield* ensure(project.id);
    }
  });

  return ProjectChats.of({ ensure, start });
});

export const layer = Layer.effect(ProjectChats, make);
