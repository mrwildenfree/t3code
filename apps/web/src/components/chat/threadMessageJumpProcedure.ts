import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type AttachmentLibraryMomentTarget,
  type ChatAttachmentId,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { m } from "../../i18n/messages";
import type { TimelineEntry } from "../../session-logic";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { toastManager } from "../ui/toast";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import type { ThreadMessageJumpRequest } from "./threadMessageJumpStore";

export type JumpTargetHistory =
  | { readonly _tag: "loading" }
  | { readonly _tag: "found" }
  | { readonly _tag: "failed" };

export type JumpTargetPhase =
  | { readonly _tag: "loading" }
  | { readonly _tag: "expanding" }
  | { readonly _tag: "ready"; readonly rowId: string; readonly entryId: string }
  | { readonly _tag: "failed" };

export interface JumpThreadSnapshot {
  readonly found: boolean;
  readonly hasMoreHistory: boolean;
  readonly workAnchorId?: TurnItemId | undefined;
  readonly loadFailed?: true;
}

export type JumpHistoryOutcome =
  | { readonly _tag: "found" }
  | { readonly _tag: "failed"; readonly title: string; readonly description: string }
  | { readonly _tag: "aborted" };

type HistoryPageResult = Effect.Success<
  ReturnType<typeof threadEnvironment.loadEarlierHistory.run>
>;

const MAX_JUMP_PAGES = 20;
const HISTORY_COMMAND_LABEL = "load attachment moment history";
const HISTORY_LOAD_ERROR = "Could not load history.";

const COULD_NOT_LOAD = {
  _tag: "failed",
  title: msg("Could not load that moment"),
  description: msg("Load earlier turns in this thread, then try jumping to the upload again."),
} as const;

const UNAVAILABLE = {
  _tag: "failed",
  title: msg("That upload moment is unavailable"),
  description: msg("The message or thread turn may have been removed or compacted."),
} as const;

function turnItemMatchesMomentTarget(
  item: OrchestrationV2TurnItem,
  target: AttachmentLibraryMomentTarget,
): boolean {
  switch (target.kind) {
    case "message":
      return (
        (item.type === "user_message" || item.type === "assistant_message") &&
        item.messageId === target.messageId
      );
    case "sent-message":
      return (
        item.id === target.turnItemId &&
        item.type === "dynamic_tool" &&
        item.status === "completed" &&
        sentMessageFromToolItem(item) !== undefined
      );
    case "tool-output":
      return item.id === target.turnItemId && item.type === "dynamic_tool";
    case "question-answer":
      return item.id === target.turnItemId && item.type === "user_input_request";
  }
}

function timelineEntryMatchesMomentTarget(
  entry: TimelineEntry,
  target: AttachmentLibraryMomentTarget,
): boolean {
  switch (target.kind) {
    case "message":
      return entry.kind === "message" && entry.message.id === target.messageId;
    case "sent-message":
      return entry.kind === "sent-message" && entry.id === target.turnItemId;
    case "tool-output":
      return (
        ((entry.kind === "html-render" || entry.kind === "sent-message") &&
          entry.id === target.turnItemId) ||
        (entry.kind === "work" && entry.entry.projectedItem?.sourceItemId === target.turnItemId)
      );
    case "question-answer":
      return (
        entry.kind === "work" &&
        (entry.id === target.turnItemId || entry.entry.projectedItem?.item.id === target.turnItemId)
      );
  }
}

export function findTimelineMomentEntry(
  entries: ReadonlyArray<TimelineEntry>,
  target: AttachmentLibraryMomentTarget,
): TimelineEntry | undefined {
  if (target.kind === "tool-output") {
    const app = entries.find(
      (entry) => entry.kind === "mcp-app" && entry.itemId === target.turnItemId,
    );
    if (app) return app;
  }
  return entries.find((entry) => timelineEntryMatchesMomentTarget(entry, target));
}

function throughEntryIdForTarget(target: AttachmentLibraryMomentTarget): string {
  switch (target.kind) {
    case "message":
      return target.messageId;
    case "sent-message":
    case "tool-output":
    case "question-answer":
      return target.turnItemId;
  }
}

async function loadJumpTargetHistory(input: {
  readonly signal: AbortSignal;
  readonly readThread: () => Promise<JumpThreadSnapshot | null>;
  readonly loadThrough: (workAnchorId?: TurnItemId) => Promise<HistoryPageResult>;
}): Promise<JumpHistoryOutcome> {
  for (let attempts = 0; ; attempts += 1) {
    const thread = await input.readThread();
    if (thread === null || input.signal.aborted) return { _tag: "aborted" };
    if (thread.loadFailed) return COULD_NOT_LOAD;
    if (thread.found) return { _tag: "found" };
    if (!thread.hasMoreHistory && thread.workAnchorId === undefined) return UNAVAILABLE;
    if (attempts >= MAX_JUMP_PAGES) return COULD_NOT_LOAD;
    const result = await input.loadThrough(thread.workAnchorId);
    if (input.signal.aborted) return { _tag: "aborted" };
    if (result._tag === "error") return COULD_NOT_LOAD;
    if (result._tag === "noop") return UNAVAILABLE;
  }
}

export function resolveJumpTargetPhase(input: {
  readonly history: JumpTargetHistory;
  readonly target: AttachmentLibraryMomentTarget;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
}): JumpTargetPhase {
  if (input.history._tag === "failed") return { _tag: "failed" };
  const source = findTimelineMomentEntry(input.entries, input.target);
  if (!source) return { _tag: "loading" };

  let row: MessagesTimelineRow | undefined;
  switch (input.target.kind) {
    case "message": {
      const targetMessageId = input.target.messageId;
      row = input.rows.find(
        (candidate) => candidate.kind === "message" && candidate.message.id === targetMessageId,
      );
      break;
    }
    case "sent-message": {
      const targetItemId = input.target.turnItemId;
      row = input.rows.find(
        (candidate) => candidate.kind === "sent-message" && candidate.id === targetItemId,
      );
      break;
    }
    case "tool-output":
      row = input.rows.find((candidate) => candidate.id === source.id);
      break;
    case "question-answer":
      row = input.rows.find(
        (candidate) =>
          (candidate.kind === "work" &&
            (candidate.id === source.id ||
              candidate.groupedEntries.some((workEntry) => workEntry.id === source.id))) ||
          (candidate.kind === "work-live" &&
            candidate.groupedEntries.some((workEntry) => workEntry.id === source.id)),
      );
      break;
  }

  if (row) {
    return { _tag: "ready", rowId: row.id, entryId: source.id };
  }
  return { _tag: "expanding" };
}

type ThreadDetail<K extends keyof typeof environmentThreadDetails> = Atom.Type<
  ReturnType<(typeof environmentThreadDetails)[K]>
>;

function jumpThreadSnapshot(input: {
  readonly thread: OrchestrationV2ThreadProjection | null;
  readonly history: ThreadDetail<"historyAtom">;
  readonly status: ThreadDetail<"statusAtom">;
  readonly error: ThreadDetail<"errorAtom">;
  readonly target: AttachmentLibraryMomentTarget;
}): JumpThreadSnapshot | null {
  if (input.history.loading) return null;
  if (input.thread === null) {
    if (input.status === "deleted") return { found: false, hasMoreHistory: false };
    return input.error === null ? null : { found: false, hasMoreHistory: false, loadFailed: true };
  }
  const found = input.thread.visibleTurnItems.some(({ item }) =>
    turnItemMatchesMomentTarget(item, input.target),
  );
  const work = input.target.kind === "tool-output" ? input.target.work : undefined;
  // An omitted item can be inside the current window even when there is no older history.
  const anchor =
    found || work === undefined
      ? undefined
      : input.thread.visibleTurnItems.findLast(
          ({ sourceThreadId, item }) =>
            sourceThreadId === work.sourceThreadId &&
            item.runId === work.runId &&
            item.deferredWork !== undefined &&
            item.ordinal <= work.ordinal &&
            work.ordinal <= item.deferredWork.lastOrdinal,
        );
  return {
    found,
    hasMoreHistory: input.history.hasMoreHistory,
    workAnchorId: anchor?.sourceItemId,
  };
}

function waitForSettledThread(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<JumpThreadSnapshot | null>,
  signal: AbortSignal,
): Promise<JumpThreadSnapshot | null> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    const finish = (value: JumpThreadSnapshot | null) => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    const check = (value: JumpThreadSnapshot | null) => {
      if (value !== null) finish(value);
    };
    signal.addEventListener("abort", onAbort);
    unsubscribe = registry.subscribe(atom, check);
    if (settled) unsubscribe();
    else check(registry.get(atom));
  });
}

interface JumpHistoryKey {
  readonly requestId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly targetKind: AttachmentLibraryMomentTarget["kind"];
  readonly messageId: MessageId | undefined;
  readonly turnItemId: TurnItemId | undefined;
  readonly questionId: string | undefined;
  readonly workSourceThreadId: ThreadId | undefined;
  readonly workRunId: RunId | undefined;
  readonly workOrdinal: number | undefined;
  readonly attachmentId: ChatAttachmentId | undefined;
}

function momentTargetFromKey(key: JumpHistoryKey): AttachmentLibraryMomentTarget | null {
  switch (key.targetKind) {
    case "message":
      return key.messageId === undefined
        ? null
        : {
            kind: "message",
            messageId: key.messageId,
            ...(key.attachmentId !== undefined ? { attachmentId: key.attachmentId } : {}),
          };
    case "sent-message":
      return key.turnItemId === undefined
        ? null
        : {
            kind: "sent-message",
            turnItemId: key.turnItemId,
            ...(key.attachmentId !== undefined ? { attachmentId: key.attachmentId } : {}),
          };
    case "tool-output":
      return key.turnItemId === undefined
        ? null
        : {
            kind: "tool-output",
            turnItemId: key.turnItemId,
            ...(key.workSourceThreadId !== undefined &&
            key.workRunId !== undefined &&
            key.workOrdinal !== undefined
              ? {
                  work: {
                    sourceThreadId: key.workSourceThreadId,
                    runId: key.workRunId,
                    ordinal: key.workOrdinal,
                  },
                }
              : {}),
          };
    case "question-answer":
      return key.turnItemId === undefined ||
        key.questionId === undefined ||
        key.attachmentId === undefined
        ? null
        : {
            kind: "question-answer",
            turnItemId: key.turnItemId,
            questionId: key.questionId,
            attachmentId: key.attachmentId,
          };
  }
}

const jumpHistoryAtom = Atom.family((key: JumpHistoryKey) => {
  const target = momentTargetFromKey(key);
  const ref = { environmentId: key.environmentId, threadId: key.threadId };
  const stateAtom = environmentThreadDetails.stateAtom(ref);
  const settledThreadAtom = Atom.make((get) => {
    if (!target) return { found: false, hasMoreHistory: false };
    const state = get(stateAtom);
    return jumpThreadSnapshot({
      thread: Option.getOrNull(state.data),
      history: state.history,
      status: state.status,
      error: Option.getOrNull(state.error),
      target,
    });
  });

  return Atom.make((get): JumpTargetHistory => {
    if (!target) return { _tag: "failed" };
    const controller = new AbortController();
    get.addFinalizer(() => controller.abort());
    const throughEntryId = throughEntryIdForTarget(target);
    void loadJumpTargetHistory({
      signal: controller.signal,
      readThread: () => waitForSettledThread(get.registry, settledThreadAtom, controller.signal),
      loadThrough: async (workAnchorId) => {
        const result = await runAtomCommand(
          get.registry,
          threadEnvironment.loadEarlierHistory,
          {
            environmentId: key.environmentId,
            input: {
              threadId: key.threadId,
              ...(workAnchorId === undefined ? { throughEntryId } : { workAnchorId }),
            },
          },
          { label: HISTORY_COMMAND_LABEL, reportFailure: false },
        );
        return result._tag === "Success"
          ? result.value
          : { _tag: "error", message: HISTORY_LOAD_ERROR };
      },
    }).then((outcome) => {
      if (outcome._tag === "aborted") return;
      if (outcome._tag === "failed") {
        toastManager.add({
          type: "warning",
          title: m(outcome.title),
          description: m(outcome.description),
        });
      }
      get.setSelf({ _tag: outcome._tag });
    });
    return { _tag: "loading" };
  }).pipe(Atom.withLabel(`attachment-jump:history:${key.requestId}`));
});

const NO_JUMP_HISTORY_ATOM = Atom.make<JumpTargetHistory>({ _tag: "loading" });

export function useThreadMessageJumpHistory(
  request: ThreadMessageJumpRequest | null,
): JumpTargetHistory {
  const work = request?.target.kind === "tool-output" ? request.target.work : undefined;
  return useAtomValue(
    request === null
      ? NO_JUMP_HISTORY_ATOM
      : jumpHistoryAtom({
          requestId: request.requestId,
          environmentId: request.environmentId,
          threadId: request.threadId,
          targetKind: request.target.kind,
          messageId: request.target.kind === "message" ? request.target.messageId : undefined,
          turnItemId: request.target.kind !== "message" ? request.target.turnItemId : undefined,
          workSourceThreadId: work?.sourceThreadId,
          workRunId: work?.runId,
          workOrdinal: work?.ordinal,
          questionId:
            request.target.kind === "question-answer" ? request.target.questionId : undefined,
          attachmentId:
            request.target.kind === "tool-output" ? undefined : request.target.attachmentId,
        }),
  );
}
