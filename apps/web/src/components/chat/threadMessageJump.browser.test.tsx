import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  ChatAttachmentId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadHistoryPage,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { clearThreadMessageJump, requestThreadMessageJump } from "./threadMessageJumpStore";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const encodeHistoryPage = Schema.encodeSync(OrchestrationV2ThreadHistoryPage);
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function pngResponse() {
  const bytes = Uint8Array.from(atob(SAMPLE_PNG_BASE64), (ch) => ch.charCodeAt(0));
  return new Response(bytes, { status: 200, headers: { "content-type": "image/png" } });
}

function makeTurnPair(
  threadId: ThreadId,
  turnIndex: number,
  attachment?: { readonly id: ChatAttachmentId; readonly name: string },
): ReadonlyArray<OrchestrationV2TurnItem> {
  const runId = RunId.make(`${threadId}-run-${turnIndex}`);
  const userMessageId = MessageId.make(`${threadId}-msg-user-${turnIndex}`);
  return [
    {
      id: TurnItemId.make(`${threadId}-item-user-${turnIndex}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: turnIndex * 2,
      status: "completed",
      title: null,
      startedAt: AT,
      completedAt: AT,
      updatedAt: AT,
      type: "user_message",
      messageId: userMessageId,
      text: `Prompt on turn ${turnIndex}`,
      inputIntent: "turn_start",
      createdBy: "user",
      creationSource: "web",
      attachments: attachment
        ? [
            {
              type: "image",
              id: attachment.id,
              name: attachment.name,
              mimeType: "image/png",
              sizeBytes: 512,
            },
          ]
        : [],
    },
    {
      id: TurnItemId.make(`${threadId}-item-assistant-${turnIndex}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: turnIndex * 2 + 1,
      status: "completed",
      title: null,
      startedAt: AT,
      completedAt: AT,
      updatedAt: AT,
      type: "assistant_message",
      messageId: MessageId.make(`${threadId}-msg-assistant-${turnIndex}`),
      text: `Assistant reply ${turnIndex}\n\nReviewed the requested layout cleanly.`,
      streaming: false,
    },
  ];
}

function jumpTestScope() {
  return {
    async [Symbol.asyncDispose]() {
      clearThreadMessageJump();
      await page.viewport(1280, 800);
    },
  };
}

describe("threadMessageJump", () => {
  it("pages earlier thread history, highlights the target attachment tile, and clears on Escape", async () => {
    await using _cleanup = jumpTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const threadId = ThreadId.make("thread-paged-jump");
    const earlyAttachmentId = ChatAttachmentId.make("att-early-shot");
    const earlyMessageId = MessageId.make(`${threadId}-msg-user-0`);
    const olderItems = [
      ...makeTurnPair(threadId, 0, { id: earlyAttachmentId, name: "early-shot.png" }),
      ...makeTurnPair(threadId, 1),
    ];
    const recentItems = Array.from({ length: 12 }, (_, idx) =>
      makeTurnPair(threadId, idx + 2),
    ).flat();

    const runs = Array.from({ length: 14 }, (_, idx) => ({
      id: RunId.make(`${threadId}-run-${idx}`),
      threadId,
      ordinal: idx + 1,
      providerInstanceId: "codex" as never,
      modelSelection: { instanceId: "codex" as never, model: "gpt-5.4" },
      providerThreadId: null,
      userMessageId: MessageId.make(`${threadId}-msg-user-${idx}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed" as const,
      requestedAt: AT,
      startedAt: AT,
      completedAt: AT,
      checkpointId: null,
      contextHandoffId: null,
    }));

    const fixture: FakeThread = {
      id: threadId,
      title: "Paged Thread Jump",
      runs,
      items: recentItems,
      olderItems,
    };

    let historyRequests = 0;
    using _env = installFakeEnvironment([fixture], {
      acceptCommands: true,
      attachmentLibrary: true,
      onFetch: (url) => {
        if (url.pathname.endsWith("/history")) {
          historyRequests += 1;
        }
        if (url.pathname === "/api/assets/fake") return pngResponse();
        return null;
      },
    });
    using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, () =>
      Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
    );
    using _listRpc = answerRpc(ORCHESTRATION_V2_WS_METHODS.listAttachments, () =>
      Effect.succeed({ items: [], nextCursor: null, totalCount: 0, revision: 1 }),
    );

    requestThreadMessageJump({
      environmentId: ENVIRONMENT_ID,
      threadId,
      target: {
        kind: "message",
        messageId: earlyMessageId,
        attachmentId: earlyAttachmentId,
        slot: 0,
      },
    });

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText("Prompt on turn 0")).toBeVisible();

    await vi.waitFor(
      () => {
        expect(historyRequests).toBeGreaterThanOrEqual(1);
        const tile = screen.container.querySelector<HTMLElement>(
          `[data-attachment-jump-id="${earlyAttachmentId}"]`,
        );
        expect(tile).not.toBeNull();
        expect(tile!.getAttribute("data-jump-highlighted")).toBe("true");
      },
      { timeout: 10_000 },
    );

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(
      () => {
        const tile = screen.container.querySelector<HTMLElement>(
          `[data-attachment-jump-id="${earlyAttachmentId}"]`,
        );
        expect(tile).not.toBeNull();
        expect(tile!.getAttribute("data-jump-highlighted")).toBeNull();
      },
      { timeout: 10_000 },
    );
  });

  it("keeps the target in view after a jump into a thread whose timeline has not mounted yet", async () => {
    await using _cleanup = jumpTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const threadId = ThreadId.make("thread-cold-jump");
    const attachmentId = ChatAttachmentId.make("att-cold-shot");
    const items = Array.from({ length: 6 }, (_, idx) =>
      makeTurnPair(
        threadId,
        idx,
        idx === 1 ? { id: attachmentId, name: "cold-shot.png" } : undefined,
      ),
    ).flat();
    const runs = Array.from({ length: 6 }, (_, idx) => ({
      id: RunId.make(`${threadId}-run-${idx}`),
      threadId,
      ordinal: idx + 1,
      providerInstanceId: "codex" as never,
      modelSelection: { instanceId: "codex" as never, model: "gpt-5.4" },
      providerThreadId: null,
      userMessageId: MessageId.make(`${threadId}-msg-user-${idx}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed" as const,
      requestedAt: AT,
      startedAt: AT,
      completedAt: AT,
      checkpointId: null,
      contextHandoffId: null,
    }));

    // The thread's history arrives after the route opened, as on a cold load.
    using _env = installFakeEnvironment([{ id: threadId, title: "Cold Jump", runs, items }], {
      acceptCommands: true,
      threadSnapshotDelayMs: 400,
      attachmentLibrary: true,
      onFetch: (url) => (url.pathname === "/api/assets/fake" ? pngResponse() : null),
    });
    // The tile's image URL resolves once the jump settled, so the row can grow after the scroll.
    let releaseAssetUrl = () => {};
    const assetUrlGate = new Promise<void>((resolve) => {
      releaseAssetUrl = resolve;
    });
    let assetUrlResolved = false;
    using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, () =>
      Effect.promise(() => assetUrlGate).pipe(
        Effect.map(() => {
          assetUrlResolved = true;
          return { relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 };
        }),
      ),
    );
    using _listRpc = answerRpc(ORCHESTRATION_V2_WS_METHODS.listAttachments, () =>
      Effect.succeed({ items: [], nextCursor: null, totalCount: 0, revision: 1 }),
    );

    // The request lands before any timeline exists, as when the gallery opens another thread.
    requestThreadMessageJump({
      environmentId: ENVIRONMENT_ID,
      threadId,
      target: {
        kind: "message",
        messageId: MessageId.make(`${threadId}-msg-user-1`),
        attachmentId,
        slot: 0,
      },
    });

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    const targetTop = () => {
      const scroller = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll");
      const tile = screen.container.querySelector<HTMLElement>(
        `[data-attachment-jump-id="${attachmentId}"]`,
      );
      if (!scroller || !tile) return null;
      return {
        offset: tile.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
        scrollTop: scroller.scrollTop,
        max: scroller.scrollHeight - scroller.clientHeight,
      };
    };

    await vi.waitFor(
      () => {
        const tile = screen.container.querySelector<HTMLElement>(
          `[data-attachment-jump-id="${attachmentId}"]`,
        );
        expect(tile?.getAttribute("data-jump-highlighted")).toBe("true");
      },
      { timeout: 10_000 },
    );
    // Settling hands the list back to live follow. A follow left engaged scrolls the list to its
    // end, so sample the position across polls instead of reading it once.
    releaseAssetUrl();
    const samples: Array<ReturnType<typeof targetTop>> = [];
    await vi.waitFor(
      () => {
        samples.push(targetTop());
        expect(assetUrlResolved).toBe(true);
        expect(samples.length).toBeGreaterThan(20);
      },
      { timeout: 10_000, interval: 50 },
    );
    for (const position of samples) {
      expect(position).not.toBeNull();
      expect(position!.max).toBeGreaterThan(0);
      expect(position!.scrollTop).toBeLessThan(position!.max - 1);
      expect(position!.offset).toBeGreaterThanOrEqual(0);
    }
  });

  it("opens archived threads read-only without unarchiving or allowing question/checkpoint mutations", async () => {
    await using _cleanup = jumpTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const activeThreadId = ThreadId.make("thread-active-home");
    const archivedThreadId = ThreadId.make("thread-archived-target");
    const archivedAttachmentId = ChatAttachmentId.make("att-archived-shot");
    const archivedMessageId = MessageId.make(`${archivedThreadId}-msg-user-0`);
    const questionRequestId = RuntimeRequestId.make("archived-question-req");
    const archivedRunId = RunId.make(`${archivedThreadId}-run-0`);

    const activeThread: FakeThread = {
      id: activeThreadId,
      title: "Active Thread",
      runs: [],
      items: makeTurnPair(activeThreadId, 0),
    };
    const archivedThread: FakeThread = {
      id: archivedThreadId,
      title: "Archived Design Exploration",
      archivedAt: AT,
      runs: [
        {
          id: archivedRunId,
          threadId: archivedThreadId,
          ordinal: 1,
          providerInstanceId: "codex" as never,
          modelSelection: { instanceId: "codex" as never, model: "gpt-5.4" },
          providerThreadId: null,
          userMessageId: archivedMessageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: AT,
          startedAt: AT,
          completedAt: AT,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      items: [
        ...makeTurnPair(archivedThreadId, 0, {
          id: archivedAttachmentId,
          name: "archived-shot.png",
        }),
        {
          id: TurnItemId.make(`${archivedThreadId}-item-question`),
          threadId: archivedThreadId,
          runId: archivedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "completed",
          title: null,
          startedAt: AT,
          completedAt: AT,
          updatedAt: AT,
          type: "user_input_request",
          requestId: questionRequestId,
          responseMode: "message",
          questions: [
            {
              id: "choice",
              header: "Choice",
              question: "Proceed with archived change?",
              required: true,
              allowCustomAnswer: false,
              options: [{ label: "Yes", value: "yes", description: "Apply option" }],
            },
          ],
        },
      ],
      runtimeRequests: [
        {
          id: questionRequestId,
          nodeId: NodeId.make("archived-node"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: AT,
          resolvedAt: null,
        },
      ],
      checkpoints: [
        {
          id: CheckpointId.make("cp-archived-0"),
          threadId: archivedThreadId,
          scopeId: CheckpointScopeId.make("scope-archived-0"),
          runId: archivedRunId,
          nodeId: NodeId.make("archived-node"),
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/checkpoints/archived-0"),
          status: "ready",
          files: [{ path: "src/index.ts", kind: "modified", additions: 1, deletions: 0 }],
          capturedAt: AT,
        },
      ],
    };

    using _env = installFakeEnvironment([activeThread, archivedThread], {
      acceptCommands: true,
      attachmentLibrary: true,
      onFetch: (url) => (url.pathname === "/api/assets/fake" ? pngResponse() : null),
    });
    using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, () =>
      Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
    );

    requestThreadMessageJump({
      environmentId: ENVIRONMENT_ID,
      threadId: archivedThreadId,
      archivedThread: true,
      target: {
        kind: "message",
        messageId: archivedMessageId,
        attachmentId: archivedAttachmentId,
        slot: 0,
      },
    });

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${archivedThreadId}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    await expect
      .element(page.getByText("This thread is archived. Unarchive to continue the conversation."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Unarchive" })).toBeVisible();

    await vi.waitFor(() => {
      const tile = screen.container.querySelector<HTMLElement>(
        `[data-attachment-jump-id="${archivedAttachmentId}"]`,
      );
      expect(tile?.getAttribute("data-jump-highlighted")).toBe("true");
    });

    // Attempting to submit the pending question or press Enter must dispatch zero mutations.
    const submitQuestion =
      screen.container.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(submitQuestion?.disabled ?? true).toBe(true);
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      const tile = screen.container.querySelector<HTMLElement>(
        `[data-attachment-jump-id="${archivedAttachmentId}"]`,
      );
      expect(tile?.getAttribute("data-jump-highlighted")).toBeNull();
    });
    expect(dispatchedCommands()).toEqual([]);
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${archivedThreadId}`);
  });

  it("dismisses an active jump highlight on Escape before a conflicting thread.stop binding", async () => {
    await using _cleanup = jumpTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const runningThreadId = ThreadId.make("thread-running-escape");
    const attachmentId = ChatAttachmentId.make("att-running-shot");
    const messageId = MessageId.make(`${runningThreadId}-msg-user-0`);
    const runningRunId = RunId.make(`${runningThreadId}-run-0`);

    const runningThread: FakeThread = {
      id: runningThreadId,
      title: "Running Turn Thread",
      runs: [
        {
          id: runningRunId,
          threadId: runningThreadId,
          ordinal: 1,
          providerInstanceId: "codex" as never,
          modelSelection: { instanceId: "codex" as never, model: "gpt-5.4" },
          providerThreadId: null,
          userMessageId: messageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: AT,
          startedAt: AT,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      items: [
        {
          id: TurnItemId.make(`${runningThreadId}-item-user-0`),
          threadId: runningThreadId,
          runId: runningRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: AT,
          completedAt: AT,
          updatedAt: AT,
          type: "user_message",
          messageId,
          text: "Running prompt with attachment",
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
          attachments: [
            {
              type: "image",
              id: attachmentId,
              name: "running-shot.png",
              mimeType: "image/png",
              sizeBytes: 512,
            },
          ],
        },
      ],
    };

    using _env = installFakeEnvironment([runningThread], {
      acceptCommands: true,
      attachmentLibrary: true,
      keybindings: compileResolvedKeybindingsConfig([{ key: "escape", command: "thread.stop" }]),
      onFetch: (url) => (url.pathname === "/api/assets/fake" ? pngResponse() : null),
    });
    using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, () =>
      Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
    );

    requestThreadMessageJump({
      environmentId: ENVIRONMENT_ID,
      threadId: runningThreadId,
      target: {
        kind: "message",
        messageId,
        attachmentId,
        slot: 0,
      },
    });

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${runningThreadId}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    await vi.waitFor(() => {
      const tile = screen.container.querySelector<HTMLElement>(
        `[data-attachment-jump-id="${attachmentId}"]`,
      );
      expect(tile?.getAttribute("data-jump-highlighted")).toBe("true");
    });

    // First Escape dismisses the highlight without interrupting the running turn.
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      const tile = screen.container.querySelector<HTMLElement>(
        `[data-attachment-jump-id="${attachmentId}"]`,
      );
      expect(tile?.getAttribute("data-jump-highlighted")).toBeNull();
    });
    expect(dispatchedCommands().some((cmd) => cmd.type === "run.interrupt")).toBe(false);

    // Second Escape fires the bound thread.stop command now that no jump highlight is active.
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(dispatchedCommands().some((cmd) => cmd.type === "run.interrupt")).toBe(true);
    });
  });

  it("blocks hidden-tagged archived threads even when a jump request marks archivedThread", async () => {
    await using _cleanup = jumpTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const visibleThreadId = ThreadId.make("thread-visible-fallback");
    const secretArchivedId = ThreadId.make("thread-secret-archived");
    const secretAttachmentId = ChatAttachmentId.make("att-secret");

    using _env = installFakeEnvironment(
      [
        {
          id: visibleThreadId,
          title: "Public Thread",
          runs: [],
          items: makeTurnPair(visibleThreadId, 0),
        },
        {
          id: secretArchivedId,
          title: "Secret Archived Thread",
          archivedAt: AT,
          tags: ["private"],
          runs: [],
          items: makeTurnPair(secretArchivedId, 0, {
            id: secretAttachmentId,
            name: "secret.png",
          }),
        },
      ],
      {
        acceptCommands: true,
        attachmentLibrary: true,
        settings: {
          hideTaggedThreads: true,
          hiddenThreadTags: ["private"],
        },
      },
    );

    requestThreadMessageJump({
      environmentId: ENVIRONMENT_ID,
      threadId: secretArchivedId,
      archivedThread: true,
      target: {
        kind: "message",
        messageId: MessageId.make(`${secretArchivedId}-msg-user-0`),
        attachmentId: secretAttachmentId,
        slot: 0,
      },
    });

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${secretArchivedId}`] }),
    );
    await router.load();
    await using _screen = await render(<AppRoot router={router} />, { router: false });

    await vi.waitFor(
      () => {
        expect(router.state.location.pathname).not.toBe(`/${ENVIRONMENT_ID}/${secretArchivedId}`);
      },
      { timeout: 10_000 },
    );
    expect(document.body.textContent).not.toContain("Secret Archived Thread");
  });

  it("hydrates an older settled thread when jumping under hideTaggedThreads while still blocking hidden-tagged older threads", async () => {
    await using _cleanup = jumpTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const activeThreadId = ThreadId.make("thread-active-visible");
    const olderVisibleId = ThreadId.make("thread-older-visible");
    const olderHiddenId = ThreadId.make("thread-older-hidden");
    const earlyAttachmentId = ChatAttachmentId.make("att-older-visible-shot");
    const earlyMessageId = MessageId.make(`${olderVisibleId}-msg-user-0`);

    const olderItems = [
      ...makeTurnPair(olderVisibleId, 0, { id: earlyAttachmentId, name: "older-visible-shot.png" }),
      ...makeTurnPair(olderVisibleId, 1),
    ];
    const recentItems = Array.from({ length: 12 }, (_, idx) =>
      makeTurnPair(olderVisibleId, idx + 2),
    ).flat();
    const runs = Array.from({ length: 14 }, (_, idx) => ({
      id: RunId.make(`${olderVisibleId}-run-${idx}`),
      threadId: olderVisibleId,
      ordinal: idx + 1,
      providerInstanceId: "codex" as never,
      modelSelection: { instanceId: "codex" as never, model: "gpt-5.4" },
      providerThreadId: null,
      userMessageId: MessageId.make(`${olderVisibleId}-msg-user-${idx}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed" as const,
      requestedAt: AT,
      startedAt: AT,
      completedAt: AT,
      checkpointId: null,
      contextHandoffId: null,
    }));

    let historyRequests = 0;
    using _env = installFakeEnvironment(
      [
        {
          id: activeThreadId,
          title: "Active Visible Thread",
          runs: [],
          items: makeTurnPair(activeThreadId, 0),
        },
        {
          id: olderVisibleId,
          title: "Older Settled Visible Thread",
          olderSettled: true,
          runs,
          items: recentItems,
          olderItems,
        },
        {
          id: olderHiddenId,
          title: "Older Settled Hidden Thread",
          olderSettled: true,
          tags: ["private"],
          runs: [],
          items: makeTurnPair(olderHiddenId, 0),
        },
      ],
      {
        acceptCommands: true,
        attachmentLibrary: true,
        settings: {
          hideTaggedThreads: true,
          hiddenThreadTags: ["private"],
        },
        onFetch: (url) => {
          if (url.pathname.endsWith("/history")) historyRequests += 1;
          return url.pathname === "/api/assets/fake" ? pngResponse() : null;
        },
      },
    );
    using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, () =>
      Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
    );

    requestThreadMessageJump({
      environmentId: ENVIRONMENT_ID,
      threadId: olderVisibleId,
      target: {
        kind: "message",
        messageId: earlyMessageId,
        attachmentId: earlyAttachmentId,
        slot: 0,
      },
    });

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${olderVisibleId}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText("Prompt on turn 0")).toBeVisible();
    await vi.waitFor(
      () => {
        expect(historyRequests).toBeGreaterThanOrEqual(1);
        expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${olderVisibleId}`);
        const tile = screen.container.querySelector<HTMLElement>(
          `[data-attachment-jump-id="${earlyAttachmentId}"]`,
        );
        expect(tile?.getAttribute("data-jump-highlighted")).toBe("true");
      },
      { timeout: 10_000 },
    );

    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: olderHiddenId },
    });
    await vi.waitFor(
      () => {
        expect(router.state.location.pathname).not.toBe(`/${ENVIRONMENT_ID}/${olderHiddenId}`);
      },
      { timeout: 10_000 },
    );
    expect(document.body.textContent).not.toContain("Older Settled Hidden Thread");
  });
});

it.each([
  { outputKind: "screenshot", deferred: false },
  { outputKind: "deferred screenshot", deferred: true },
  { outputKind: "MCP app", deferred: false },
  { outputKind: "HTML render", deferred: false },
])("jumps to the producing $outputKind when work is hidden", async ({ outputKind, deferred }) => {
  await using _cleanup = jumpTestScope();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    toolCallVisibility: "zen",
  });

  const threadId = ThreadId.make(
    `thread-tool-jump-${outputKind.toLowerCase().replaceAll(" ", "-")}`,
  );
  const [user, reply] = makeTurnPair(threadId, 0);
  const toolId = TurnItemId.make(`${threadId}:output`);
  const assetId = `${threadId}-00000000-0000-4000-8000-000000000001-html`;
  const tool: OrchestrationV2TurnItem = {
    id: toolId,
    threadId,
    runId: user!.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: "Create output",
    startedAt: AT,
    completedAt: AT,
    updatedAt: AT,
    type: "dynamic_tool",
    toolName:
      outputKind === "HTML render"
        ? "t3-code.html_render"
        : outputKind === "MCP app"
          ? "mcp__docs__chart"
          : "browser.take_screenshot",
    input: {},
    output:
      outputKind === "HTML render"
        ? { htmlRender: { attachmentId: assetId, title: "Report", height: 420 } }
        : outputKind === "MCP app"
          ? {
              t3McpApp: {
                attachmentId: assetId,
                server: "docs",
                tool: "chart",
                resourceUri: "ui://docs/chart",
              },
            }
          : { type: "image", mimeType: "image/png", data: SAMPLE_PNG_BASE64 },
  };
  const anchorId = TurnItemId.make(`${threadId}:anchor`);
  const anchor = {
    ...tool,
    id: anchorId,
    ordinal: 1,
    output: { content: "earlier work" },
    deferredWork: { cursor: "work-page", itemCount: 50, lastOrdinal: 2 },
  };
  const workRequests: URL[] = [];
  using _env = installFakeEnvironment(
    [
      {
        id: threadId,
        title: "Screenshot thread",
        runs: [],
        items: [user!, deferred ? anchor : tool, { ...reply!, ordinal: 3 }],
      },
    ],
    {
      acceptCommands: true,
      attachmentLibrary: true,
      onFetch: (url) => {
        if (!url.pathname.endsWith("/history")) return null;
        workRequests.push(url);
        return Response.json(
          encodeHistoryPage({
            snapshotSequence: 0,
            items: [
              {
                item: tool,
                sourceItemId: tool.id,
                sourceThreadId: threadId,
                position: 2,
                visibility: "local",
              },
            ],
            nextCursor: null,
            hasMoreHistory: false,
          }),
        );
      },
    },
  );
  using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
  );
  requestThreadMessageJump({
    environmentId: ENVIRONMENT_ID,
    threadId,
    target: {
      kind: "tool-output",
      turnItemId: toolId,
      ...(deferred
        ? { work: { sourceThreadId: threadId, runId: user!.runId!, ordinal: tool.ordinal } }
        : {}),
    },
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await vi.waitFor(
    () => {
      const rowId = outputKind === "MCP app" ? `mcp-app:${toolId}` : toolId;
      const row = screen.container.querySelector(`[data-timeline-row-id="${rowId}"]`);
      expect(row?.getAttribute("data-jump-highlighted")).toBe("true");
    },
    { timeout: 10_000 },
  );
  if (deferred) {
    expect(workRequests.map((url) => Object.fromEntries(url.searchParams))).toEqual([
      { cursor: "work-page", compactIds: "1", view: "work", throughEntryId: anchorId },
    ]);
  } else {
    expect(workRequests).toHaveLength(0);
  }
});
