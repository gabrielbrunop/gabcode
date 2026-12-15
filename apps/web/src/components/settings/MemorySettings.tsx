import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  MemorySuspectedSecret,
  MemoryPin,
  MemoryActInput,
  MemoryPinSuggestion,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { textDirection } from "~/textDirection";
import { serverEnvironment } from "../../state/server";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useEnvironmentProviders } from "../../state/environments";
import { MemoryImportSection } from "./MemoryImport";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { TextGenerationTaskPicker } from "./TextGeneratorsSettings";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const SHARED = "shared";

function useScopeLabel(): (scope: string) => string {
  const gt = useGT();
  const projects = useProjects();
  return (scope) =>
    scope === SHARED
      ? gt`Every project`
      : (projects.find((project) => project.id === scope)?.title ?? gt`A removed project`);
}

function ScopeSelect(props: {
  readonly value: string;
  readonly onChange: (scope: string) => void;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const projects = useProjects();
  const label = useScopeLabel();
  const choices = [SHARED, ...new Set(projects.map((project) => project.id as string))];
  return (
    <Select
      value={props.value}
      disabled={props.disabled}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger aria-label={gt`Where the pin applies`} className="min-w-44" size="xs">
        <SelectValue>{label(props.value)}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {choices.map((scope) => (
          <SelectItem key={scope} value={scope} label={label(scope)}>
            <span dir={textDirection(label(scope))}>{label(scope)}</span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function useMemoryAction(environmentId: EnvironmentId) {
  const gt = useGT();
  const act = useAtomCommand(serverEnvironment.actOnMemory, { label: "memory pins act" });
  const [busy, setBusy] = useState(false);
  const run = async (input: MemoryActInput) => {
    if (busy) return false;
    setBusy(true);
    const result = await act({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not change memory`,
          description: String(squashAtomCommandFailure(result)),
        }),
      );
      return false;
    }
    return true;
  };
  return { run, busy };
}

function SuggestionRow(props: {
  readonly environmentId: EnvironmentId;
  readonly suggestion: MemoryPinSuggestion;
  readonly pin: MemoryPin | undefined;
}) {
  const gt = useGT();
  const { suggestion } = props;
  const [text, setText] = useState(suggestion.text ?? "");
  const [scope, setScope] = useState(suggestion.scope);
  const { run, busy } = useMemoryAction(props.environmentId);
  const title =
    suggestion.edit === "add"
      ? gt`Pin a new instruction`
      : suggestion.edit === "replace"
        ? gt`Change pin ${suggestion.pinId ?? ""}`
        : gt`Remove pin ${suggestion.pinId ?? ""}`;
  return (
    <SettingsRow
      title={title}
      description={
        <span className="flex flex-col gap-1">
          {props.pin !== undefined && suggestion.edit !== "add" ? (
            <span dir={textDirection(props.pin.text)}>
              <T>Now:</T> {props.pin.text}
            </span>
          ) : null}
          <span>
            <T>
              From your message #<Var>{suggestion.sourceSeq}</Var>
            </T>
          </span>
        </span>
      }
    >
      <div className="flex flex-col gap-2 px-3 pb-3 sm:px-4">
        {suggestion.edit === "remove" ? null : (
          <Textarea
            aria-label={gt`Pin text`}
            value={text}
            dir={textDirection(text)}
            onChange={(event) => setText(event.target.value)}
            rows={2}
          />
        )}
        <div className="flex flex-wrap items-center gap-2">
          {suggestion.edit === "remove" ? null : (
            <ScopeSelect value={scope} onChange={setScope} disabled={busy} />
          )}
          <Button
            size="xs"
            disabled={busy || (suggestion.edit !== "remove" && text.trim() === "")}
            onClick={() =>
              void run({
                action: "answer",
                suggestionId: suggestion.id,
                accept: true,
                ...(suggestion.edit === "remove" ? {} : { text, scope }),
              })
            }
          >
            {suggestion.edit === "remove" ? <T>Remove pin</T> : <T>Accept</T>}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run({ action: "answer", suggestionId: suggestion.id, accept: false })
            }
          >
            <T>Dismiss</T>
          </Button>
        </div>
      </div>
    </SettingsRow>
  );
}

function PinRow(props: { readonly environmentId: EnvironmentId; readonly pin: MemoryPin }) {
  const gt = useGT();
  const label = useScopeLabel();
  const { pin } = props;
  const { run, busy } = useMemoryAction(props.environmentId);
  const gone = pin.state === "removed" || pin.state === "archived";
  const stateLabel =
    pin.state === "title"
      ? gt`Unused for 30 days: agents see only its title`
      : pin.state === "archived"
        ? gt`Archived after a year unused`
        : pin.state === "removed"
          ? gt`Removed`
          : null;
  return (
    <SettingsRow
      title={
        <span dir={textDirection(pin.title)}>
          {pin.id} · {pin.title}
        </span>
      }
      description={<span dir={textDirection(pin.text)}>{pin.text}</span>}
      status={
        <span>
          {label(pin.scope)}
          {stateLabel === null ? null : ` · ${stateLabel}`}
        </span>
      }
      control={
        <Button
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => void run({ action: gone ? "restore" : "remove", pinId: pin.id })}
        >
          {gone ? <T>Restore</T> : <T>Remove</T>}
        </Button>
      }
    />
  );
}

function NewPinRow(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [scope, setScope] = useState(SHARED);
  const { run, busy } = useMemoryAction(props.environmentId);
  return (
    <SettingsRow
      title={gt`New pin`}
      description={gt`An instruction agents keep in sight, in your words.`}
    >
      <div className="flex flex-col gap-2 px-3 pb-3 sm:px-4">
        <Textarea
          aria-label={gt`Pin text`}
          value={text}
          dir={textDirection(text)}
          onChange={(event) => setText(event.target.value)}
          rows={2}
        />
        <div className="flex flex-wrap items-center gap-2">
          <ScopeSelect value={scope} onChange={setScope} disabled={busy} />
          <Button
            size="xs"
            disabled={busy || text.trim() === ""}
            onClick={async () => {
              if (await run({ action: "pin", text, scope })) setText("");
            }}
          >
            <T>Pin</T>
          </Button>
        </div>
      </div>
    </SettingsRow>
  );
}

function SecretRow(props: {
  readonly environmentId: EnvironmentId;
  readonly secret: MemorySuspectedSecret;
}) {
  const { secret } = props;
  const { run, busy } = useMemoryAction(props.environmentId);
  return (
    <SettingsRow
      title={secret.label}
      description={
        <span>
          <T>
            Entry #<Var>{secret.seq}</Var>: <Var>{secret.preview}</Var>
          </T>
        </span>
      }
      control={
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="destructive"
            disabled={busy}
            onClick={() => void run({ action: "redact_secret", secretId: secret.id })}
          >
            <T>Redact</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void run({ action: "keep_secret", secretId: secret.id })}
          >
            <T>Keep</T>
          </Button>
        </div>
      }
    />
  );
}

function MemoryForEnvironment(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const query = useAtomValue(
    serverEnvironment.memoryLive({ environmentId: props.environmentId, input: {} }),
  );
  const snapshot = AsyncResult.getOrElse(query, () => null);
  if (snapshot === null) return null;
  const pins = new Map(snapshot.pins.map((pin) => [pin.id, pin]));
  const inSight = snapshot.pins.filter((pin) => pin.state === "full" || pin.state === "title");
  const gone = snapshot.pins.filter((pin) => pin.state === "removed" || pin.state === "archived");
  return (
    <>
      {snapshot.secrets.length === 0 ? null : (
        <SettingsSection
          title={gt`Possible secrets`}
          description={gt`Found in what agents and tools wrote. Redacting removes only that text, from memory and from the chat.`}
        >
          {snapshot.secrets.map((secret) => (
            <SecretRow key={secret.id} environmentId={props.environmentId} secret={secret} />
          ))}
        </SettingsSection>
      )}
      {snapshot.suggestions.length === 0 ? null : (
        <SettingsSection
          title={gt`Suggested`}
          description={gt`Read from your messages. Nothing changes until you accept.`}
        >
          {snapshot.suggestions.map((suggestion) => (
            <SuggestionRow
              key={suggestion.id}
              environmentId={props.environmentId}
              suggestion={suggestion}
              pin={suggestion.pinId === null ? undefined : pins.get(suggestion.pinId)}
            />
          ))}
        </SettingsSection>
      )}
      <SettingsSection
        title={gt`Pins`}
        description={gt`Every agent request carries these, word for word: every project's first, then the project's own.`}
      >
        {inSight.map((pin) => (
          <PinRow key={pin.id} environmentId={props.environmentId} pin={pin} />
        ))}
        <NewPinRow environmentId={props.environmentId} />
      </SettingsSection>
      {gone.length === 0 ? null : (
        <SettingsSection title={gt`Removed and archived`}>
          {gone.map((pin) => (
            <PinRow key={pin.id} environmentId={props.environmentId} pin={pin} />
          ))}
        </SettingsSection>
      )}
      <MemoryImportSection environmentId={props.environmentId} progress={snapshot.import} />
    </>
  );
}

// Fixed choices rather than a typed number: each is a size the batching rules were checked at.
const VIEW_CHOICES = [64_000, 128_000, 256_000, 512_000] as const;
const RECENT_CHOICES = [10_000, 20_000, 40_000, 80_000] as const;

function SizeSelect(props: {
  readonly label: string;
  readonly value: number;
  readonly choices: ReadonlyArray<number>;
  readonly onChange: (value: number) => void;
}) {
  const gt = useGT();
  const text = (bytes: number) => gt`${{ size: Math.round(bytes / 1000) }} KB`;
  const choices = props.choices.includes(props.value)
    ? props.choices
    : [...props.choices, props.value].toSorted((a, b) => a - b);
  return (
    <Select
      value={String(props.value)}
      onValueChange={(value) => {
        if (value !== null) props.onChange(Number(value));
      }}
    >
      <SelectTrigger aria-label={props.label} className="min-w-28" size="xs">
        <SelectValue>{text(props.value)}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {choices.map((bytes) => (
          <SelectItem key={bytes} value={String(bytes)} label={text(bytes)}>
            {text(bytes)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function MemoryOptions(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const setting = useSearchableSetting();
  const providers = useEnvironmentProviders().get(props.environmentId) ?? EMPTY_SERVER_PROVIDERS;
  return (
    <SettingsSection title={gt`How memory works`}>
      <SettingsRow
        serverScoped
        settingKeys={["memoryModelSelection"]}
        {...setting("memory-model")}
        description={gt`Writes the summary lines of the view. A cheap, fast model is enough.`}
        control={
          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2">
            <TextGenerationTaskPicker
              environmentId={props.environmentId}
              providers={providers}
              settingKey="memoryModelSelection"
              label=""
            />
          </div>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["memoryViewBytes"]}
        {...setting("memory-view-size")}
        description={gt`How much summary of the past every request carries. When the view grows past this, old lines merge until it is half as big.`}
        control={
          <SizeSelect
            label={gt`View size`}
            value={settings.memoryViewBytes ?? DEFAULT_UNIFIED_SETTINGS.memoryViewBytes}
            choices={VIEW_CHOICES}
            onChange={(memoryViewBytes) => updateSettings({ memoryViewBytes })}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["memoryRecentBytes"]}
        {...setting("memory-recent-window")}
        description={gt`How much of the latest conversation is sent word for word. Older turns live on in the view.`}
        control={
          <SizeSelect
            label={gt`Recent window`}
            value={settings.memoryRecentBytes ?? DEFAULT_UNIFIED_SETTINGS.memoryRecentBytes}
            choices={RECENT_CHOICES}
            onChange={(memoryRecentBytes) => updateSettings({ memoryRecentBytes })}
          />
        }
      />
    </SettingsSection>
  );
}

export function MemorySettingsPanel() {
  const environmentId = usePrimaryEnvironmentId();
  return (
    <SettingsPageContainer>
      {environmentId === null ? null : <MemoryForEnvironment environmentId={environmentId} />}
      {environmentId === null ? null : <MemoryOptions environmentId={environmentId} />}
    </SettingsPageContainer>
  );
}
