import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  type AssetCreateUrlInput,
  AttachmentLibraryCursorExpiredError,
  type AttachmentLibraryGetUsagesInput,
  type AttachmentLibraryGroupItem,
  type AttachmentLibraryListInput,
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import {
  closeAttachmentInspector,
  closeMediaGallery,
  openMediaGallery,
  setMediaGalleryEnvironment,
  useMediaGalleryStore,
} from "./mediaGalleryStore";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { clearThreadMessageJump, useThreadMessageJumpStore } from "./threadMessageJumpStore";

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

const AT = "2026-03-17T19:12:28.000Z";
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const OTHER_PROJECT_ID = ProjectId.make("project-other");

function makeGalleryItems(count: number): ReadonlyArray<AttachmentLibraryGroupItem> {
  return Array.from({ length: count }, (_, index) => {
    const isImage = index % 4 !== 3;
    const projectId = index % 2 === 0 ? PROJECT_ID : OTHER_PROJECT_ID;
    const projectTitle = index % 2 === 0 ? "render" : "other-app";
    return {
      groupKey: `group-${index}`,
      attachmentType: isImage ? ("image" as const) : ("file" as const),
      isImage,
      name: isImage ? `screenshot-${index}.png` : `spec-${index}.md`,
      mimeType: isImage ? "image/png" : "text/markdown",
      sizeBytes: 1024 + index * 32,
      fileAvailable: true,
      dimensions: isImage ? { width: 800, height: 600 } : null,
      attachmentId: ChatAttachmentId.make(`att-${index}`),
      latestUsedAt: `2026-03-17T19:${String(59 - (index % 50)).padStart(2, "0")}:00.000Z`,
      firstUsedAt: AT,
      usageCount: index === 0 ? 2 : 1,
      threadCount: index === 0 ? 2 : 1,
      latestUsage: {
        projectId,
        projectTitle,
        threadTitle: `Discussion ${index}`,
        threadArchived: false,
        createdAt: AT,
        promptSnippet: `Inspect asset ${index} layout`,
        threadId: ThreadId.make(`thread-${index}`),
        messageId: MessageId.make(`message-${index}`),
      },
    };
  });
}

function pngResponse() {
  const bytes = Uint8Array.from(atob(SAMPLE_PNG_BASE64), (ch) => ch.charCodeAt(0));
  return new Response(bytes, { status: 200, headers: { "content-type": "image/png" } });
}

function wavResponse() {
  const numSamples = 800;
  const dataSize = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);
  return new Response(buf, { status: 200, headers: { "content-type": "audio/wav" } });
}

function galleryTestScope() {
  return {
    async [Symbol.asyncDispose]() {
      clearThreadMessageJump();
      closeAttachmentInspector();
      closeMediaGallery();
      await page.viewport(1280, 800);
    },
  };
}

describe("DraftAttachmentGallery & AttachmentInspectorDialog", () => {
  it("keeps the centered draft composer stationary at scrollTop = 0 and suppresses when empty or compact", async () => {
    await using _cleanup = galleryTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const emptyDraftId = DraftId.make("draft-empty-gallery");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), emptyDraftId);

    let withoutGalleryTop = 0;
    {
      let listCalled = false;
      using _env = installFakeEnvironment([], {
        acceptCommands: true,
        attachmentLibrary: true,
      });
      using _rpc = answerRpc(ORCHESTRATION_V2_WS_METHODS.listAttachments, () => {
        listCalled = true;
        return Effect.succeed({
          items: [],
          nextCursor: null,
          totalCount: 0,
          revision: 1,
        });
      });

      const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${emptyDraftId}`] }));
      await router.load();
      await using screen = await render(<AppRoot router={router} />, { router: false });

      await vi.waitFor(
        () => {
          expect(listCalled).toBe(true);
          const stack = screen.container.querySelector<HTMLElement>(
            '[data-chat-composer-stack="true"]',
          );
          expect(stack).not.toBeNull();
          expect(
            screen.container
              .querySelector('[data-draft-attachment-gallery="true"]')
              ?.classList.contains("hidden"),
          ).toBe(true);
        },
        { timeout: 10_000 },
      );
      withoutGalleryTop = screen.container
        .querySelector<HTMLElement>('[data-chat-composer-stack="true"]')!
        .getBoundingClientRect().top;
    }

    const items = makeGalleryItems(24);
    {
      const fullDraftId = DraftId.make("draft-with-gallery");
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), fullDraftId);

      using _env = installFakeEnvironment([], {
        acceptCommands: true,
        attachmentLibrary: true,
        onFetch: (url) => (url.pathname === "/api/assets/fake" ? pngResponse() : null),
      });
      using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, () =>
        Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
      );
      using _listRpc = answerRpc(ORCHESTRATION_V2_WS_METHODS.listAttachments, () =>
        Effect.succeed({
          items: items.slice(0, 18),
          nextCursor: "cursor-1",
          totalCount: items.length,
          revision: 1,
        }),
      );

      const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${fullDraftId}`] }));
      await router.load();
      await using screen = await render(<AppRoot router={router} />, { router: false });

      await expect.element(page.getByText("Recent uploads")).toBeVisible();
      await expect.element(page.getByText("screenshot-0.png")).toBeVisible();

      const withGalleryOverlay = screen.container.querySelector<HTMLElement>(
        '[data-chat-composer-overlay="true"]',
      )!;
      expect(withGalleryOverlay.scrollTop).toBe(0);
      const withGalleryTop = screen.container
        .querySelector<HTMLElement>('[data-chat-composer-stack="true"]')!
        .getBoundingClientRect().top;
      expect(Math.abs(withGalleryTop - withoutGalleryTop)).toBeLessThanOrEqual(1);

      await page.viewport(1280, 500);
      await vi.waitFor(() => {
        const gallery = screen.container.querySelector<HTMLElement>(
          '[data-draft-attachment-gallery="true"]',
        );
        expect(gallery).toBeNull();
      });
    }

    // Opening directly in a compact viewport must not query listAttachments and keeps a multiline
    // composer completely inside the viewport.
    {
      await page.viewport(1280, 500);
      const compactDraftId = DraftId.make("draft-compact-500");
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), compactDraftId);
      useComposerDraftStore
        .getState()
        .setPrompt(
          compactDraftId,
          "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8",
        );

      let compactListCalls = 0;
      using _compactEnv = installFakeEnvironment([], {
        acceptCommands: true,
        attachmentLibrary: true,
      });
      using _compactListRpc = answerRpc(ORCHESTRATION_V2_WS_METHODS.listAttachments, () => {
        compactListCalls += 1;
        return Effect.succeed({ items: [], nextCursor: null, totalCount: 0, revision: 1 });
      });

      const compactRouter = getRouter(
        createMemoryHistory({ initialEntries: [`/draft/${compactDraftId}`] }),
      );
      await compactRouter.load();
      await using compactScreen = await render(<AppRoot router={compactRouter} />, {
        router: false,
      });

      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
      expect(compactListCalls).toBe(0);
      expect(
        compactScreen.container.querySelector('[data-draft-attachment-gallery="true"]'),
      ).toBeNull();
      const compactStack = compactScreen.container.querySelector<HTMLElement>(
        '[data-chat-composer-stack="true"]',
      )!;
      expect(compactStack.getBoundingClientRect().bottom).toBeLessThanOrEqual(500);
    }
  });

  it("filters, recovers from expired cursors on load more, scopes inspector, steps, and jumps to moment", async () => {
    await using _cleanup = galleryTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const targetThreadId = ThreadId.make("thread-0");
    const targetAttachmentId = ChatAttachmentId.make("att-0");
    const targetMessageId = MessageId.make("message-0");
    const items = makeGalleryItems(42);
    const draftId = DraftId.make("draft-gallery-flow");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

    // Verify modal environment selection resets on close + reopen without leaking prior choice.
    openMediaGallery({ environmentId: ENVIRONMENT_ID, initialProjectId: PROJECT_ID });
    setMediaGalleryEnvironment(EnvironmentId.make("env-other"));
    closeMediaGallery();
    openMediaGallery({ environmentId: ENVIRONMENT_ID, initialProjectId: null });
    expect(useMediaGalleryStore.getState().galleryModal.selectedEnvironmentId).toBe(ENVIRONMENT_ID);
    closeMediaGallery();

    let expireNextCursorOnce = true;
    const recordedUsageInputs: Array<AttachmentLibraryGetUsagesInput> = [];
    const targetTimestamp = DateTime.makeUnsafe(AT);

    using _env = installFakeEnvironment(
      [
        {
          id: targetThreadId,
          title: "Discussion 0",
          runs: [],
          items: [
            {
              id: TurnItemId.make("turn-item-0"),
              threadId: targetThreadId,
              runId: RunId.make("run-0"),
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: targetTimestamp,
              completedAt: targetTimestamp,
              updatedAt: targetTimestamp,
              type: "user_message",
              messageId: targetMessageId,
              text: "Inspect asset 0 layout",
              inputIntent: "turn_start",
              createdBy: "user",
              creationSource: "web",
              attachments: [
                {
                  type: "image",
                  id: targetAttachmentId,
                  name: "screenshot-0.png",
                  mimeType: "image/png",
                  sizeBytes: 1024,
                },
              ],
            },
          ],
        },
      ],
      {
        acceptCommands: true,
        attachmentLibrary: true,
        extraProjects: [{ id: OTHER_PROJECT_ID, title: "other-app" }],
        onFetch: (url) => (url.pathname === "/api/assets/fake" ? pngResponse() : null),
      },
    );
    using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, () =>
      Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
    );
    using _listRpc = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.listAttachments,
      (payload: AttachmentLibraryListInput) => {
        if (payload.cursor === "cursor-1" && expireNextCursorOnce) {
          expireNextCursorOnce = false;
          return Effect.fail(new AttachmentLibraryCursorExpiredError({ operation: "list" }));
        }
        const filtered = items.filter((item) => {
          if (payload.projectId && item.latestUsage.projectId !== payload.projectId) return false;
          if (payload.kind === "images" && !item.isImage) return false;
          if (payload.kind === "files" && item.isImage) return false;
          if (
            payload.query &&
            !item.name.toLowerCase().includes(payload.query.toLowerCase()) &&
            !item.latestUsage.threadTitle.toLowerCase().includes(payload.query.toLowerCase())
          ) {
            return false;
          }
          return true;
        });
        const limit = payload.limit ?? 18;
        const offset =
          payload.cursor === "cursor-1" ? limit : payload.cursor === "cursor-2" ? limit * 2 : 0;
        const slice = filtered.slice(offset, offset + limit);
        const nextOffset = offset + slice.length;
        const nextCursor =
          nextOffset >= filtered.length ? null : nextOffset === limit ? "cursor-1" : "cursor-2";
        return Effect.succeed({
          items: slice,
          nextCursor,
          totalCount: filtered.length,
          revision: 2,
        });
      },
    );
    using _usagesRpc = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getAttachmentUsages,
      (payload: AttachmentLibraryGetUsagesInput) => {
        recordedUsageInputs.push(payload);
        const matched = items.find((entry) => entry.groupKey === payload.groupKey) ?? items[0]!;
        return Effect.succeed({
          groupKey: matched.groupKey,
          attachmentType: matched.attachmentType,
          isImage: matched.isImage,
          name: matched.name,
          mimeType: matched.mimeType,
          sizeBytes: matched.sizeBytes,
          fileAvailable: matched.fileAvailable,
          dimensions: matched.dimensions,
          representativeAttachmentId: matched.attachmentId,
          totalUsages: matched.usageCount,
          totalThreads: matched.threadCount,
          nextCursor: null,
          usages: [
            {
              occurrenceKey: `occ-${matched.groupKey}`,
              attachmentId: matched.attachmentId,
              attachmentName: matched.name,
              mimeType: matched.mimeType,
              sizeBytes: matched.sizeBytes,
              fileAvailable: matched.fileAvailable,
              displayThreadId: targetThreadId,
              sourceThreadId: targetThreadId,
              inherited: false,
              projectId: matched.latestUsage.projectId,
              projectTitle: matched.latestUsage.projectTitle,
              threadTitle: matched.latestUsage.threadTitle,
              threadArchived: false,
              threadBranch: "feat/gallery",
              messageRole: "user" as const,
              createdBy: "user" as const,
              createdAt: AT,
              target: {
                kind: "message" as const,
                messageId: matched.latestUsage.messageId,
                attachmentId: matched.attachmentId,
                slot: 0,
              },
              promptSnippet: matched.latestUsage.promptSnippet,
              assistantReplySnippet: "Checked the header alignment on mobile.",
              runStatus: "completed",
              editedFileCount: 2,
              toolCallCount: 4,
            },
          ],
        });
      },
    );

    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText("screenshot-0.png")).toBeVisible();

    const overlay = screen.container.querySelector<HTMLElement>(
      '[data-chat-composer-overlay="true"]',
    )!;
    overlay.scrollTop = overlay.scrollHeight;
    await vi.waitFor(() => expect(expireNextCursorOnce).toBe(false), { timeout: 10_000 });
    if (screen.container.querySelector('[data-attachment-card-key="group-20"]') === null) {
      await userEvent.click(page.getByRole("button", { name: "Load more" }));
    }
    await expect.element(page.getByText("screenshot-20.png")).toBeVisible();
    overlay.scrollTop = overlay.scrollHeight;
    await expect.element(page.getByText("screenshot-40.png")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Load more" })).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Files", exact: true }));
    await expect.element(page.getByText("spec-3.md")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "All", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "This project", exact: true }));
    await expect.element(page.getByText("screenshot-0.png")).toBeVisible();

    await userEvent.click(
      page.getByRole("button", { name: "Inspect screenshot-0.png from Discussion 0" }),
    );
    await expect.element(page.getByText("Conversation moments")).toBeVisible();
    await expect.element(page.getByText("Checked the header alignment on mobile.")).toBeVisible();
    expect(recordedUsageInputs.at(-1)?.projectId).toBe(PROJECT_ID);

    await userEvent.click(page.getByRole("button", { name: "All uses", exact: true }));
    await vi.waitFor(() => {
      expect(recordedUsageInputs.length).toBeGreaterThanOrEqual(2);
      expect(recordedUsageInputs.at(-1)?.projectId).toBeUndefined();
    });

    await userEvent.keyboard("{ArrowRight}");
    await expect.element(page.getByText(/^2 \/ /)).toBeVisible();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(page.getByText(/^1 \/ /)).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Jump to moment" }));

    await vi.waitFor(
      () => {
        expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${targetThreadId}`);
        const tile = screen.container.querySelector<HTMLElement>(
          `[data-attachment-jump-id="${targetAttachmentId}"]`,
        );
        expect(tile?.getAttribute("data-jump-highlighted")).toBe("true");
        expect(useThreadMessageJumpStore.getState().highlightedThreadKey).toBe(
          `${ENVIRONMENT_ID}:${targetThreadId}`,
        );
      },
      { timeout: 10_000 },
    );
  });

  it("filters by all five uploadable media kinds and renders rich embedded inspector previews", async () => {
    await using _cleanup = galleryTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const draftId = DraftId.make("draft-all-media-inspector");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

    const mixedItems: ReadonlyArray<AttachmentLibraryGroupItem> = [
      {
        groupKey: "group-md",
        attachmentType: "file",
        isImage: false,
        name: "architecture.md",
        mimeType: "text/markdown",
        sizeBytes: 256,
        fileAvailable: true,
        dimensions: null,
        attachmentId: ChatAttachmentId.make("att-md"),
        latestUsedAt: "2026-03-17T19:59:00.000Z",
        firstUsedAt: AT,
        usageCount: 1,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "Docs discussion",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Review architecture markdown",
          threadId: ThreadId.make("thread-docs"),
          messageId: MessageId.make("msg-docs"),
        },
      },
      {
        groupKey: "group-ts",
        attachmentType: "file",
        isImage: false,
        name: "classifier.ts",
        mimeType: "video/mp2t",
        sizeBytes: 128,
        fileAvailable: true,
        dimensions: null,
        attachmentId: ChatAttachmentId.make("att-ts"),
        latestUsedAt: "2026-03-17T19:58:00.000Z",
        firstUsedAt: AT,
        usageCount: 1,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "TS source check",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Fix ts mime classification",
          threadId: ThreadId.make("thread-ts"),
          messageId: MessageId.make("msg-ts"),
        },
      },
      {
        groupKey: "group-mov",
        attachmentType: "file",
        isImage: false,
        name: "walkthrough.mov",
        mimeType: "application/octet-stream",
        sizeBytes: 4096,
        fileAvailable: true,
        dimensions: null,
        attachmentId: ChatAttachmentId.make("att-mov"),
        latestUsedAt: "2026-03-17T19:57:00.000Z",
        firstUsedAt: AT,
        usageCount: 1,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "Video demo",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Watch screen capture",
          threadId: ThreadId.make("thread-mov"),
          messageId: MessageId.make("msg-mov"),
        },
      },
      {
        groupKey: "group-m4a",
        attachmentType: "file",
        isImage: false,
        name: "memo.m4a",
        mimeType: "application/octet-stream",
        sizeBytes: 2048,
        fileAvailable: true,
        dimensions: null,
        attachmentId: ChatAttachmentId.make("att-m4a"),
        latestUsedAt: "2026-03-17T19:56:00.000Z",
        firstUsedAt: AT,
        usageCount: 1,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "Voice memo",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Listen to notes",
          threadId: ThreadId.make("thread-m4a"),
          messageId: MessageId.make("msg-m4a"),
        },
      },
      {
        groupKey: "group-bin",
        attachmentType: "file",
        isImage: false,
        name: "weights.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 8192,
        fileAvailable: true,
        dimensions: null,
        attachmentId: ChatAttachmentId.make("att-bin"),
        latestUsedAt: "2026-03-17T19:55:00.000Z",
        firstUsedAt: AT,
        usageCount: 1,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "Binary weights",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Download artifact",
          threadId: ThreadId.make("thread-bin"),
          messageId: MessageId.make("msg-bin"),
        },
      },
    ];

    const recordedKinds: Array<string> = [];
    using _env = installFakeEnvironment([], {
      acceptCommands: true,
      attachmentLibrary: true,
      onFetch: (url) => {
        if (url.pathname === "/api/assets/att-md") {
          return new Response("# Architecture Guide\n\nRendered inside the upload inspector.\n", {
            status: 200,
            headers: { "content-type": "text/markdown" },
          });
        }
        if (url.pathname === "/api/assets/att-ts") {
          return new Response("export const kind: string = 'ts-source';\n", {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }
        if (url.pathname === "/api/assets/att-m4a") {
          return wavResponse();
        }
        return pngResponse();
      },
    });
    using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, (payload: AssetCreateUrlInput) => {
      const id = payload.resource._tag === "attachment" ? payload.resource.attachmentId : "fake";
      return Effect.succeed({ relativeUrl: `/api/assets/${id}`, expiresAt: 4_102_444_800_000 });
    });
    using _listRpc = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.listAttachments,
      (payload: AttachmentLibraryListInput) => {
        recordedKinds.push(payload.kind ?? "all");
        const filtered = mixedItems.filter((item) => {
          if (payload.kind === "images") return item.isImage;
          if (payload.kind === "video") return item.attachmentId === "att-mov";
          if (payload.kind === "audio") return item.attachmentId === "att-m4a";
          if (payload.kind === "files") {
            return (
              item.attachmentId === "att-md" ||
              item.attachmentId === "att-ts" ||
              item.attachmentId === "att-bin"
            );
          }
          return true;
        });
        return Effect.succeed({
          items: filtered,
          nextCursor: null,
          totalCount: filtered.length,
          revision: 1,
        });
      },
    );
    using _usagesRpc = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getAttachmentUsages,
      (payload: AttachmentLibraryGetUsagesInput) => {
        const matched = mixedItems.find((entry) => entry.groupKey === payload.groupKey)!;
        return Effect.succeed({
          groupKey: matched.groupKey,
          attachmentType: matched.attachmentType,
          isImage: matched.isImage,
          name: matched.name,
          mimeType: matched.mimeType,
          sizeBytes: matched.sizeBytes,
          fileAvailable: matched.fileAvailable,
          dimensions: matched.dimensions,
          representativeAttachmentId: matched.attachmentId,
          totalUsages: matched.usageCount,
          totalThreads: matched.threadCount,
          nextCursor: null,
          usages: [],
        });
      },
    );

    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _screen = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText("architecture.md")).toBeVisible();

    for (const [label, expectedKind, expectedFile] of [
      ["Video", "video", "walkthrough.mov"],
      ["Audio", "audio", "memo.m4a"],
      ["Files", "files", "classifier.ts"],
      ["All", "all", "architecture.md"],
    ] as const) {
      await userEvent.click(page.getByRole("button", { name: label, exact: true }));
      await vi.waitFor(() => {
        expect(recordedKinds).toContain(expectedKind);
      });
      await expect.element(page.getByText(expectedFile)).toBeVisible();
    }

    // 1. Markdown renders inside embedded AttachmentFilePreview without duplicate header chrome.
    await userEvent.click(
      page.getByRole("button", { name: "Inspect architecture.md from Docs discussion" }),
    );
    await expect.element(page.getByText("Rendered inside the upload inspector.")).toBeVisible();
    const embeddedStage = document.querySelector<HTMLElement>(
      '[data-attachment-embedded-preview="true"]',
    )!;
    expect(embeddedStage).not.toBeNull();
    expect(embeddedStage.textContent).not.toContain("Attachment");
    expect(embeddedStage.querySelector('[aria-label="Save file"]')).toBeNull();
    await expect.element(page.getByRole("button", { name: "Show markdown source" })).toBeVisible();

    // 2. `.ts` labeled `video/mp2t` renders source text preview (never `<video>`).
    await userEvent.click(page.getByRole("button", { name: "Next upload" }));
    await expect.element(page.getByRole("button", { name: "Copy contents" })).toBeVisible();
    await vi.waitFor(() => {
      const diffHost = document.querySelector<HTMLElement>(
        '[data-attachment-embedded-preview="true"] diffs-container',
      );
      expect(diffHost).not.toBeNull();
      expect(diffHost?.shadowRoot?.textContent).toContain("ts-source");
    });
    expect(document.querySelector('[data-attachment-inspector="true"] video')).toBeNull();

    // 3. `.mov` labeled `application/octet-stream` renders video player.
    await userEvent.click(page.getByRole("button", { name: "Next upload" }));
    await vi.waitFor(() => {
      const video = document.querySelector<HTMLVideoElement>(
        '[data-attachment-inspector="true"] video',
      );
      expect(video).not.toBeNull();
      expect(video?.getAttribute("aria-label")).toBe("walkthrough.mov");
    });

    // 4. `.m4a` labeled `application/octet-stream` renders inline audio player (`InlineAudioPreview`).
    await userEvent.click(page.getByRole("button", { name: "Next upload" }));
    await expect
      .element(
        page.getByRole("button", {
          name: /^(?:Loading|Play|Audio unavailable\. Retry) memo\.m4a$/,
        }),
      )
      .toBeVisible();
    await vi.waitFor(() => {
      const audio = document.querySelector<HTMLAudioElement>(
        '[data-attachment-inspector="true"] audio[aria-label="memo.m4a"]',
      );
      expect(audio).not.toBeNull();
    });

    // 5. Unsupported binary `.bin` renders clear download fallback.
    await userEvent.click(page.getByRole("button", { name: "Next upload" }));
    await expect.element(page.getByText("Download to open in another app.")).toBeVisible();
  });
});
