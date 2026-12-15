// Importing history (DESIGN 3.11): choose a source, see what it would add and the likely secrets
// in it, choose which to redact, then commit. Nothing enters memory before the commit.
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  MemoryImportFormat,
  MemoryImportPreview,
  MemoryImportProgress,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, Var, msg, useGT, useMessages } from "gt-react";
import { ChevronUpIcon, FolderIcon } from "lucide-react";
import { useState } from "react";

import { readLocalApi } from "../../localApi";
import { useProjects } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const SOURCES = [
  {
    value: "auto",
    label: msg({ context: "an import source" })`Find out from the folder`,
  },
  {
    value: "claude_code",
    label: msg({ context: "an import source" })`Claude Code transcripts`,
  },
  {
    value: "claude_export",
    label: msg({ context: "an import source" })`Claude data export`,
  },
  {
    value: "chatgpt_export",
    label: msg({ context: "an import source" })`ChatGPT data export`,
  },
  { value: "gabmem", label: msg({ context: "an import source" })`gabmem memories` },
  { value: "gabcode", label: msg({ context: "an import source" })`GabCode import files` },
] satisfies ReadonlyArray<{ value: MemoryImportFormat; label: unknown }>;

function ImportProgressRow(props: { readonly progress: MemoryImportProgress }) {
  const { entries, toSummarize, toPlace } = props.progress;
  if (entries === 0 && toPlace === 0) return null;
  return (
    <SettingsRow
      title={
        <T>
          <Var>{entries}</Var> imported entries
        </T>
      }
      description={
        toSummarize === 0 && toPlace === 0 ? (
          <T>All summarized and placed.</T>
        ) : (
          <T>
            Summarizing in the background: <Var>{toSummarize}</Var> entries to summarize,{" "}
            <Var>{toPlace}</Var> memories to place. Turns never wait for it.
          </T>
        )
      }
    />
  );
}

/** Folders on the server's machine, one level at a time; a desktop app uses its own picker. */
function FolderBrowser(props: {
  readonly environmentId: EnvironmentId;
  readonly onChoose: (path: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [current, setCurrent] = useState("~/");
  const query = useAtomValue(
    filesystemEnvironment.browse({
      environmentId: props.environmentId,
      input: { partialPath: current },
    }),
  );
  const result = AsyncResult.getOrElse(query, () => null);
  const parent = result?.parentPath ?? null;
  const up = parent === null ? null : parent.replace(/[\\/][^\\/]+[\\/]?$/u, "") || "/";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Choose the folder to import`}</DialogTitle>
          <DialogDescription>{parent ?? gt`Reading…`}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ul className="flex max-h-80 flex-col overflow-y-auto">
            {up === null || up === parent ? null : (
              <li>
                <Button variant="ghost" size="sm" onClick={() => setCurrent(`${up}/`)}>
                  <ChevronUpIcon />
                  <T>Up</T>
                </Button>
              </li>
            )}
            {(result?.entries ?? []).map((entry) => (
              <li key={entry.fullPath}>
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start"
                  onClick={() => setCurrent(`${entry.fullPath}/`)}
                >
                  <FolderIcon />
                  <span className="truncate">{entry.name}</span>
                </Button>
              </li>
            ))}
          </ul>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={parent === null}
            onClick={() => parent !== null && props.onChoose(parent)}
          >
            <T>Choose this folder</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ReviewDialog(props: {
  readonly preview: MemoryImportPreview;
  readonly busy: boolean;
  readonly onCommit: (redact: ReadonlySet<number>) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { preview } = props;
  // Every likely secret starts chosen for redaction: keeping one is the deliberate act.
  const [redact, setRedact] = useState<ReadonlySet<number>>(
    () => new Set(preview.secrets.map((_, index) => index)),
  );
  const nothing = preview.conversations === 0 && preview.pins === 0 && preview.toPlace === 0;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onClose();
      }}
    >
      <DialogPopup className="max-w-2xl" showCloseButton={!props.busy}>
        <DialogHeader>
          <DialogTitle>{gt`Review the import`}</DialogTitle>
          <DialogDescription>
            <T>
              <Var>{preview.conversations}</Var> conversations with <Var>{preview.entries}</Var>{" "}
              entries, <Var>{preview.pins}</Var> pins and <Var>{preview.toPlace}</Var> memories for
              a model to place. <Var>{preview.skipped}</Var> were imported before and are left out.
            </T>
          </DialogDescription>
        </DialogHeader>
        {preview.secrets.length === 0 ? null : (
          <DialogPanel>
            <p className="mb-2 text-sm">
              <T>Likely secrets. Checked ones are masked before anything enters memory.</T>
            </p>
            <ul className="flex max-h-80 flex-col gap-1 overflow-y-auto">
              {preview.secrets.map((secret, index) => (
                <li key={`${secret.item}:${secret.entry}:${secret.start}`}>
                  <label className="flex cursor-pointer items-start gap-2 text-sm">
                    <Checkbox
                      className="mt-0.5"
                      checked={redact.has(index)}
                      disabled={props.busy}
                      onCheckedChange={(checked) =>
                        setRedact((current) => {
                          const next = new Set(current);
                          if (checked === true) next.add(index);
                          else next.delete(index);
                          return next;
                        })
                      }
                    />
                    <span className="min-w-0">
                      <span className="font-medium">{secret.label}</span>{" "}
                      <span className="break-all text-muted-foreground">{secret.context}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </DialogPanel>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={props.busy} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={props.busy || nothing} onClick={() => props.onCommit(redact)}>
            <T>Import</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function MemoryImportSection(props: {
  readonly environmentId: EnvironmentId;
  readonly progress: MemoryImportProgress;
}) {
  const gt = useGT();
  const messages = useMessages();
  const projects = useProjects();
  const prepareImport = useAtomCommand(serverEnvironment.prepareMemoryImport, {
    label: "memory import prepare",
  });
  const commitImport = useAtomCommand(serverEnvironment.commitMemoryImport, {
    label: "memory import commit",
  });
  const [format, setFormat] = useState<MemoryImportFormat>("auto");
  const [folder, setFolder] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [preview, setPreview] = useState<MemoryImportPreview | null>(null);
  const [busy, setBusy] = useState(false);

  const report = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure") return;
    if (isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: String(squashAtomCommandFailure(result)),
      }),
    );
  };

  const chooseFolder = async () => {
    const api = readLocalApi();
    if (window.desktopBridge !== undefined && api !== undefined) {
      const picked = await api.dialogs.pickFolder();
      if (picked) setFolder(picked);
      return;
    }
    setBrowsing(true);
  };

  const review = async () => {
    if (folder === null || busy) return;
    setBusy(true);
    const result = await prepareImport({
      environmentId: props.environmentId,
      input: { path: folder, format, projectId: format === "gabmem" ? null : projectId },
    });
    setBusy(false);
    if (result._tag === "Failure") return report(gt`Could not read the import`, result);
    setPreview(result.value);
  };

  const commit = async (redact: ReadonlySet<number>) => {
    if (preview === null) return;
    setBusy(true);
    const result = await commitImport({
      environmentId: props.environmentId,
      input: {
        importId: preview.importId,
        redactions: preview.secrets
          .filter((_, index) => redact.has(index))
          .map((secret) => ({
            item: secret.item,
            entry: secret.entry,
            span: [secret.start, secret.end] as const,
          })),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") return report(gt`Could not import`, result);
    setPreview(null);
    setFolder(null);
  };

  const sourceLabel = (value: MemoryImportFormat) =>
    messages(SOURCES.find((source) => source.value === value)!.label);
  const projectLabel = (id: string | null) =>
    id === null
      ? gt`Choose a project`
      : (projects.find((project) => project.id === id)?.title ?? gt`A removed project`);
  const needsProject = format !== "gabmem";

  return (
    <SettingsSection
      title={gt`Import`}
      description={gt`Past chats from Claude Code, Claude or ChatGPT, or gabmem's memories, join memory with their original dates. Running an import again adds only what is new.`}
    >
      <ImportProgressRow progress={props.progress} />
      <SettingsRow
        title={gt`Source`}
        control={
          <Select
            value={format}
            onValueChange={(value) => {
              if (value !== null) setFormat(value as MemoryImportFormat);
            }}
          >
            <SelectTrigger aria-label={gt`Import source`} className="min-w-52" size="xs">
              <SelectValue>{sourceLabel(format)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {SOURCES.map((source) => (
                <SelectItem key={source.value} value={source.value} label={messages(source.label)}>
                  {messages(source.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt`Folder`}
        description={
          folder ?? gt`An export's folder, a folder of transcripts, or gabmem's repository.`
        }
        control={
          <Button size="xs" variant="outline" onClick={() => void chooseFolder()}>
            <FolderIcon />
            <T>Choose…</T>
          </Button>
        }
      />
      {needsProject ? (
        <SettingsRow
          title={gt`Project`}
          description={gt`Conversations join this project's memory. gabmem's memories choose their own projects.`}
          control={
            <Select
              value={projectId ?? ""}
              onValueChange={(value) => {
                if (value !== null && value !== "") setProjectId(value);
              }}
            >
              <SelectTrigger aria-label={gt`Project to import into`} className="min-w-44" size="xs">
                <SelectValue>{projectLabel(projectId)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {projects.map((project) => (
                  <SelectItem key={project.id} value={project.id} label={project.title}>
                    {project.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
      <SettingsRow
        title={gt`Review before importing`}
        control={
          <Button
            size="xs"
            disabled={
              busy || folder === null || (needsProject && projectId === null && format !== "auto")
            }
            onClick={() => void review()}
          >
            <T>Review…</T>
          </Button>
        }
      />
      {browsing ? (
        <FolderBrowser
          environmentId={props.environmentId}
          onChoose={(path) => {
            setFolder(path);
            setBrowsing(false);
          }}
          onClose={() => setBrowsing(false)}
        />
      ) : null}
      {preview === null ? null : (
        <ReviewDialog
          preview={preview}
          busy={busy}
          onCommit={(redact) => void commit(redact)}
          onClose={() => setPreview(null)}
        />
      )}
    </SettingsSection>
  );
}
