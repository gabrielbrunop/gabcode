import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { HOME_TOOL, HomeInput, HomeResult } from "../../../gabcode/memory/Home.ts";
import * as Memory from "../../../gabcode/memory/Memory.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Memory.Memory,
  ],
};

const LineId = Schema.String.annotate({
  description:
    "A line id from the memory view, such as #42+8, an entry id such as #42, or a pin id such as p3.",
});

const MemoryZoomTool = Tool.make("memory_zoom", {
  ...shared,
  description:
    "Open a memory line. A line such as #42+8 opens into its two halves; an entry such as #42 shows in full, in pages when long; a pin such as p3 shows its text. What you open lasts only for this turn.",
  parameters: Schema.Struct({
    id: LineId,
    page: Schema.optional(Schema.Int.annotate({ description: "Page of a long entry, from 1." })),
    project: Schema.optional(
      Schema.String.annotate({
        description: "Another project's name, to read its memory instead.",
      }),
    ),
  }),
  success: Schema.Struct({ text: Schema.String }),
})
  .annotate(Tool.Title, "Open a memory line")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemorySearchTool = Tool.make("memory_search", {
  ...shared,
  description:
    "Find where entries holding every given word are in the memory tree: each match's id, date and the path of lines from its view line down to it. Zoom along the path to read it.",
  parameters: Schema.Struct({
    query: Schema.String.annotate({ description: "Words that must all appear in the entry." }),
    project: Schema.optional(
      Schema.String.annotate({
        description: "Another project's name, to read its memory instead.",
      }),
    ),
  }),
  success: Schema.Struct({ text: Schema.String }),
})
  .annotate(Tool.Title, "Search memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryDateTool = Tool.make("memory_date", {
  ...shared,
  description: "The date and time an entry was written.",
  parameters: Schema.Struct({ id: LineId }),
  success: Schema.Struct({ text: Schema.String }),
})
  .annotate(Tool.Title, "Read a memory's date")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryRebuildTool = Tool.make("memory_rebuild", {
  ...shared,
  description:
    "Rewrite a summary line from what it covers, then the lines above it. Use it when a line contradicts what you found by zooming.",
  parameters: Schema.Struct({
    id: LineId,
    reason: Schema.String.annotate({ description: "What the line got wrong." }),
  }),
  success: Schema.Struct({ text: Schema.String }),
})
  .annotate(Tool.Title, "Rebuild a memory line")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryPinsUsedTool = Tool.make("memory_pins_used", {
  ...shared,
  description:
    "Report the pins you followed this turn, by id such as p3. Pins nobody follows fade to their title and then leave your context.",
  parameters: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  success: Schema.Struct({ text: Schema.String }),
})
  .annotate(Tool.Title, "Report the pins a turn used")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// What a linked machine calls for a worker it runs for a project chat here; no agent sees it.
const MemoryHomeTool = Tool.make(HOME_TOOL, {
  ...shared,
  description:
    "Serve a worker that a project chat here delegated to the calling machine from this machine's memory: its turns' context, its memory reads, and its reports.",
  parameters: HomeInput,
  success: HomeResult,
})
  .annotate(Tool.Title, "Serve a remote worker's memory")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const MemoryToolkit = Toolkit.make(
  MemoryZoomTool,
  MemorySearchTool,
  MemoryDateTool,
  MemoryRebuildTool,
  MemoryPinsUsedTool,
  MemoryHomeTool,
);
