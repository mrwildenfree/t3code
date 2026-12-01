import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AssetAttachmentNotFoundError,
  type AssetCreateUrlInput,
  AttachmentLibraryCursorExpiredError,
  AttachmentLibraryGroupNotFoundError,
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

function wavBytes() {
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
  return new Uint8Array(buf);
}

function wavResponse() {
  return new Response(wavBytes(), { status: 200, headers: { "content-type": "audio/wav" } });
}

function wavDataUrl() {
  const bytes = wavBytes();
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:audio/wav;base64,${btoa(binary)}`;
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

      await expect
        .element(page.getByRole("button", { name: "Uploads", exact: true }))
        .toBeVisible();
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
      if (id === "att-m4a") {
        return Effect.succeed({ relativeUrl: wavDataUrl(), expiresAt: 4_102_444_800_000 });
      }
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
    await expect.element(page.getByRole("button", { name: "Play memo.m4a" })).toBeVisible();
    await vi.waitFor(() => {
      const audio = document.querySelector<HTMLAudioElement>(
        '[data-attachment-inspector="true"] audio[aria-label="memo.m4a"]',
      );
      expect(audio?.getAttribute("src")).toMatch(/^data:audio\/wav;base64,/);
    });

    // 5. Unsupported binary `.bin` renders clear download fallback.
    await userEvent.click(page.getByRole("button", { name: "Next upload" }));
    await expect.element(page.getByText("Download to open in another app.")).toBeVisible();
  });

  it("withdraws inspector preview on hidden error, preserves filtered card identity, uses blob attachment downloads, and guards extensionless PDF/HTML", async () => {
    await using _cleanup = galleryTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const draftId = DraftId.make("draft-inspector-hardening");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

    const items: ReadonlyArray<AttachmentLibraryGroupItem> = [
      {
        groupKey: "sha256:dupclip",
        attachmentType: "file",
        isImage: false,
        name: "clip.mov",
        mimeType: "video/quicktime",
        sizeBytes: 2048,
        fileAvailable: true,
        dimensions: null,
        attachmentId: ChatAttachmentId.make("t-1-00000000-0000-4000-8000-000000000001-mov"),
        latestUsedAt: "2026-03-17T19:59:00.000Z",
        firstUsedAt: AT,
        usageCount: 2,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "Clip thread",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Review clip",
          threadId: ThreadId.make("thread-clip"),
          messageId: MessageId.make("msg-clip"),
        },
      },
      {
        groupKey: "id:html-no-ext",
        attachmentType: "file",
        isImage: false,
        name: "page-no-ext",
        mimeType: "text/html",
        sizeBytes: 128,
        fileAvailable: true,
        dimensions: null,
        attachmentId: ChatAttachmentId.make("t-1-00000000-0000-4000-8000-000000000002-bin"),
        latestUsedAt: "2026-03-17T19:58:00.000Z",
        firstUsedAt: AT,
        usageCount: 1,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "HTML source thread",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Inspect extensionless HTML",
          threadId: ThreadId.make("thread-html"),
          messageId: MessageId.make("msg-html"),
        },
      },
      {
        groupKey: "id:pdf-no-ext",
        attachmentType: "file",
        isImage: false,
        name: "report-no-ext",
        mimeType: "application/pdf",
        sizeBytes: 512,
        fileAvailable: true,
        dimensions: null,
        attachmentId: ChatAttachmentId.make("t-1-00000000-0000-4000-8000-000000000003-bin"),
        latestUsedAt: "2026-03-17T19:57:00.000Z",
        firstUsedAt: AT,
        usageCount: 1,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "PDF thread",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Inspect extensionless PDF",
          threadId: ThreadId.make("thread-pdf"),
          messageId: MessageId.make("msg-pdf"),
        },
      },
      {
        groupKey: "id:hidden-now",
        attachmentType: "image",
        isImage: true,
        name: "now-hidden.png",
        mimeType: "image/png",
        sizeBytes: 256,
        fileAvailable: true,
        dimensions: { width: 100, height: 100 },
        attachmentId: ChatAttachmentId.make("t-1-00000000-0000-4000-8000-000000000004"),
        latestUsedAt: "2026-03-17T19:56:00.000Z",
        firstUsedAt: AT,
        usageCount: 1,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "Hidden thread",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Hidden now",
          threadId: ThreadId.make("thread-hidden"),
          messageId: MessageId.make("msg-hidden"),
        },
      },
      {
        groupKey: "id:missing-card",
        attachmentType: "image",
        isImage: true,
        name: "missing-shot.png",
        mimeType: "image/png",
        sizeBytes: 256,
        fileAvailable: false,
        dimensions: null,
        attachmentId: ChatAttachmentId.make("t-1-00000000-0000-4000-8000-000000000005"),
        latestUsedAt: "2026-03-17T19:55:00.000Z",
        firstUsedAt: AT,
        usageCount: 1,
        threadCount: 1,
        latestUsage: {
          projectId: PROJECT_ID,
          projectTitle: "render",
          threadTitle: "Missing thread",
          threadArchived: false,
          createdAt: AT,
          promptSnippet: "Missing on disk",
          threadId: ThreadId.make("thread-missing"),
          messageId: MessageId.make("msg-missing"),
        },
      },
    ];

    const assetRequests: Array<AssetCreateUrlInput["resource"]> = [];
    const downloadClicks: Array<{ readonly href: string; readonly download: string }> = [];
    using _createObjUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:inspector-download-test");
    using _anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloadClicks.push({ href: this.href, download: this.download });
      });

    using _env = installFakeEnvironment([], {
      acceptCommands: true,
      attachmentLibrary: true,
      onFetch: (url) => {
        if (url.pathname.includes("000000000002")) {
          return new Response("<html><body><p>source-only-html</p></body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        return pngResponse();
      },
    });
    using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, (payload: AssetCreateUrlInput) => {
      assetRequests.push(payload.resource);
      const id = payload.resource._tag === "attachment" ? payload.resource.attachmentId : "fake";
      return Effect.succeed({ relativeUrl: `/api/assets/${id}`, expiresAt: 4_102_444_800_000 });
    });
    using _listRpc = answerRpc(ORCHESTRATION_V2_WS_METHODS.listAttachments, () =>
      Effect.succeed({
        items,
        nextCursor: null,
        totalCount: items.length,
        revision: 1,
      }),
    );
    using _usagesRpc = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getAttachmentUsages,
      (payload: AttachmentLibraryGetUsagesInput) => {
        if (payload.groupKey === "id:hidden-now") {
          return Effect.fail(
            new AttachmentLibraryGroupNotFoundError({ groupKey: payload.groupKey }),
          );
        }
        if (payload.groupKey === "sha256:dupclip") {
          // Even if server/cache names another occurrence representative, clip.mov remains active.
          return Effect.succeed({
            groupKey: "sha256:dupclip",
            attachmentType: "file",
            isImage: false,
            name: "notes.bin",
            mimeType: "application/octet-stream",
            sizeBytes: 2048,
            fileAvailable: true,
            dimensions: null,
            representativeAttachmentId: ChatAttachmentId.make(
              "t-1-00000000-0000-4000-8000-000000000099-bin",
            ),
            totalUsages: 2,
            totalThreads: 1,
            nextCursor: null,
            usages: [
              {
                occurrenceKey: "occ-clip",
                attachmentId: ChatAttachmentId.make("t-1-00000000-0000-4000-8000-000000000001-mov"),
                attachmentName: "clip.mov",
                mimeType: "video/quicktime",
                sizeBytes: 2048,
                fileAvailable: true,
                projectId: PROJECT_ID,
                projectTitle: "render",
                threadTitle: "Clip thread",
                threadArchived: false,
                createdAt: AT,
                promptSnippet: "Review clip",
                displayThreadId: ThreadId.make("thread-clip"),
                sourceThreadId: ThreadId.make("thread-clip"),
                inherited: false,
                threadBranch: null,
                messageRole: "user",
                createdBy: "user",
                target: {
                  kind: "message",
                  messageId: MessageId.make("msg-clip"),
                  attachmentId: ChatAttachmentId.make(
                    "t-1-00000000-0000-4000-8000-000000000001-mov",
                  ),
                },
                assistantReplySnippet: null,
                runStatus: null,
                editedFileCount: 0,
                toolCallCount: 0,
              },
            ],
          });
        }
        const matched = items.find((entry) => entry.groupKey === payload.groupKey)!;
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

    // Unavailable card exposes "(unavailable)" in its accessible name.
    await expect
      .element(
        page.getByRole("button", {
          name: "Inspect missing-shot.png from Missing thread (unavailable)",
        }),
      )
      .toBeVisible();

    // 1. Opening duplicate-byte video card keeps clip.mov identity & video player.
    await userEvent.click(page.getByRole("button", { name: "Inspect clip.mov from Clip thread" }));
    await vi.waitFor(() => {
      const video = document.querySelector<HTMLVideoElement>(
        '[data-attachment-inspector="true"] video',
      );
      expect(video).not.toBeNull();
      expect(video?.getAttribute("aria-label")).toBe("clip.mov");
    });

    // 2. Extensionless HTML (-bin) avoids <iframe> and shows source text + uses blob disposition download.
    await userEvent.click(page.getByRole("button", { name: "Next upload" }));
    await vi.waitFor(() => {
      const diffHost = document.querySelector<HTMLElement>(
        '[data-attachment-embedded-preview="true"] diffs-container',
      );
      expect(diffHost).not.toBeNull();
      expect(diffHost?.shadowRoot?.textContent).toContain("source-only-html");
    });
    expect(document.querySelector('[data-attachment-inspector="true"] iframe')).toBeNull();

    await userEvent.click(page.getByRole("button", { name: "Download", exact: true }));
    await vi.waitFor(() => {
      expect(downloadClicks).toHaveLength(1);
    });
    expect(downloadClicks[0]).toEqual({
      href: "blob:inspector-download-test",
      download: "page-no-ext",
    });
    expect(
      assetRequests.some(
        (res) =>
          res._tag === "attachment" &&
          res.attachmentId === "t-1-00000000-0000-4000-8000-000000000002-bin" &&
          res.disposition === "attachment",
      ),
    ).toBe(true);

    // 3. Extensionless PDF (-bin) avoids <iframe> and shows download fallback.
    await userEvent.click(page.getByRole("button", { name: "Next upload" }));
    await expect.element(page.getByText("Download to open in another app.")).toBeVisible();
    expect(document.querySelector('[data-attachment-inspector="true"] iframe')).toBeNull();

    // 4. Hidden/missing visibility error withdraws preview, Zoom, and Download.
    await userEvent.click(page.getByRole("button", { name: "Next upload" }));
    await expect.element(page.getByText("This upload is no longer visible.")).toBeVisible();
    expect(document.querySelector('[data-attachment-preview-blocked="true"]')).not.toBeNull();
    await expect
      .element(page.getByRole("button", { name: "Download", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Zoom", exact: true }))
      .not.toBeInTheDocument();
  });

  it("recovers from expired inspector moments cursor, retries failed audio signing, and preserves draft View all filters", async () => {
    await using _cleanup = galleryTestScope();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const draftId = DraftId.make("draft-recovery-and-view-all");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

    const audioItem: AttachmentLibraryGroupItem = {
      groupKey: "group-retry-audio",
      attachmentType: "file",
      isImage: false,
      name: "demo.m4a",
      mimeType: "audio/mp4",
      sizeBytes: 1024,
      fileAvailable: true,
      dimensions: null,
      attachmentId: ChatAttachmentId.make("att-retry-audio"),
      latestUsedAt: "2026-03-17T19:59:00.000Z",
      firstUsedAt: AT,
      usageCount: 2,
      threadCount: 1,
      latestUsage: {
        projectId: PROJECT_ID,
        projectTitle: "render",
        threadTitle: "Audio retry thread",
        threadArchived: false,
        createdAt: AT,
        promptSnippet: "Listen to demo",
        threadId: ThreadId.make("thread-audio-retry"),
        messageId: MessageId.make("msg-audio-1"),
      },
    };

    let audioSignAttempts = 0;
    let allowAudioSign = false;
    let expireCursorCount = 2;
    const usageRequests: Array<AttachmentLibraryGetUsagesInput> = [];

    using _env = installFakeEnvironment([], {
      acceptCommands: true,
      attachmentLibrary: true,
      onFetch: (url) => (url.pathname.includes("att-retry-audio") ? wavResponse() : pngResponse()),
    });
    using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, (payload: AssetCreateUrlInput) => {
      if (
        payload.resource._tag === "attachment" &&
        payload.resource.attachmentId === "att-retry-audio"
      ) {
        audioSignAttempts += 1;
        if (!allowAudioSign) {
          return Effect.fail(new AssetAttachmentNotFoundError({ resource: payload.resource }));
        }
      }
      return Effect.succeed({
        relativeUrl: wavDataUrl(),
        expiresAt: 4_102_444_800_000,
      });
    });
    using _listRpc = answerRpc(ORCHESTRATION_V2_WS_METHODS.listAttachments, () =>
      Effect.succeed({
        items: [audioItem],
        nextCursor: null,
        totalCount: 1,
        revision: 1,
      }),
    );
    using _usagesRpc = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.getAttachmentUsages,
      (payload: AttachmentLibraryGetUsagesInput) =>
        Effect.promise(() => Promise.resolve()).pipe(
          Effect.andThen(() => {
            usageRequests.push(payload);
            if (payload.cursor && expireCursorCount > 0) {
              expireCursorCount -= 1;
              return Effect.fail(new AttachmentLibraryCursorExpiredError({ operation: "usages" }));
            }
            return Effect.succeed({
              groupKey: audioItem.groupKey,
              attachmentType: audioItem.attachmentType,
              isImage: audioItem.isImage,
              name: audioItem.name,
              mimeType: audioItem.mimeType,
              sizeBytes: audioItem.sizeBytes,
              fileAvailable: audioItem.fileAvailable,
              dimensions: audioItem.dimensions,
              representativeAttachmentId: audioItem.attachmentId,
              totalUsages: 2,
              totalThreads: 1,
              nextCursor: payload.cursor ? null : "expired-moments-cursor",
              usages: [
                {
                  occurrenceKey: payload.cursor ? "occ-2" : "occ-1",
                  attachmentId: audioItem.attachmentId,
                  attachmentName: audioItem.name,
                  mimeType: audioItem.mimeType,
                  sizeBytes: audioItem.sizeBytes,
                  fileAvailable: true,
                  projectId: PROJECT_ID,
                  projectTitle: "render",
                  threadTitle: audioItem.latestUsage.threadTitle,
                  threadArchived: false,
                  createdAt: AT,
                  promptSnippet: payload.cursor ? "Second moment" : "First moment",
                  displayThreadId: audioItem.latestUsage.threadId,
                  sourceThreadId: audioItem.latestUsage.threadId,
                  inherited: false,
                  threadBranch: null,
                  messageRole: "user",
                  createdBy: "user",
                  target: {
                    kind: "message",
                    messageId: MessageId.make(payload.cursor ? "msg-audio-2" : "msg-audio-1"),
                    attachmentId: audioItem.attachmentId,
                  },
                  assistantReplySnippet: null,
                  runStatus: null,
                  editedFileCount: 0,
                  toolCallCount: 0,
                },
              ],
            });
          }),
        ),
    );

    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _screen = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText("demo.m4a")).toBeVisible();

    // Preserves Video filter, This project scope, and search query through View all into the modal.
    await userEvent.click(page.getByRole("button", { name: "Video", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "This project", exact: true }));
    await userEvent.fill(page.getByRole("searchbox", { name: "Search uploads" }), "demo");
    await expect.element(page.getByRole("button", { name: "View all" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "View all" }));
    await vi.waitFor(() => {
      const modalState = useMediaGalleryStore.getState().galleryModal;
      expect(modalState.open).toBe(true);
      expect(modalState.initialKind).toBe("video");
      expect(modalState.initialScope).toBe("project");
      expect(modalState.initialQuery).toBe("demo");
    });
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(useMediaGalleryStore.getState().galleryModal.open).toBe(false);
    });

    await userEvent.click(
      page.getByRole("button", { name: "Inspect demo.m4a from Audio retry thread" }),
    );

    // 1. Audio signing failed first; Retry re-authorizes and loads <audio>.
    await expect
      .element(page.getByRole("button", { name: "Audio unavailable. Retry demo.m4a" }))
      .toBeVisible();
    const attemptsBeforeRetry = audioSignAttempts;
    expect(attemptsBeforeRetry).toBeGreaterThanOrEqual(1);
    allowAudioSign = true;
    await userEvent.click(page.getByRole("button", { name: "Audio unavailable. Retry demo.m4a" }));
    await expect.element(page.getByRole("button", { name: "Play demo.m4a" })).toBeVisible();
    await vi.waitFor(() => {
      const audio = document.querySelector<HTMLAudioElement>(
        '[data-attachment-inspector="true"] audio[aria-label="demo.m4a"]',
      );
      expect(audio?.getAttribute("src")).toMatch(/^data:audio\/wav;base64,/);
    });
    expect(audioSignAttempts).toBeGreaterThan(attemptsBeforeRetry);

    // 2. First expired cursor auto-reloads page 1; second expiry surfaces Retry that resets to page 1.
    await expect.element(page.getByRole("button", { name: "Load more occurrences" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Load more occurrences" }));
    await vi.waitFor(() => {
      expect(expireCursorCount).toBe(1);
    });
    await expect.element(page.getByRole("button", { name: "Load more occurrences" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Load more occurrences" }));
    const inspectorDialog = document.querySelector<HTMLElement>(
      '[data-attachment-inspector="true"]',
    )!;
    await vi.waitFor(() => {
      expect(expireCursorCount).toBe(0);
      expect(inspectorDialog.textContent).toContain("Retry");
    });
    const retryCountBefore = usageRequests.length;
    const retryButton = Array.from(inspectorDialog.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Retry",
    )!;
    await userEvent.click(retryButton);
    await vi.waitFor(() => {
      expect(usageRequests.length).toBeGreaterThan(retryCountBefore);
      expect(usageRequests.at(-1)?.cursor).toBeUndefined();
    });
  });
});

it("defaults to uploads, keeps the media filter on source changes, and shows an empty agent tab", async () => {
  await using _cleanup = galleryTestScope();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-agent-outputs");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  const [upload] = makeGalleryItems(1);
  using _env = installFakeEnvironment([], { acceptCommands: true, attachmentLibrary: true });
  using _list = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.listAttachments,
    (input: AttachmentLibraryListInput) => {
      const items = input.source === "agent" ? [] : [upload!];
      return Effect.succeed({ items, totalCount: items.length, nextCursor: null, revision: 1 });
    },
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  const draftGallery = page.getByRole("region", { name: "Recent uploads" });
  await expect.element(draftGallery.getByRole("heading", { name: "Recent uploads" })).toBeVisible();
  await draftGallery.getByRole("button", { name: "Agent outputs", exact: true }).click();
  await expect.element(draftGallery.getByRole("heading", { name: "Agent outputs" })).toBeVisible();
  openMediaGallery({ environmentId: ENVIRONMENT_ID });
  const modal = page.getByRole("dialog", { name: "Media & uploads" });
  await expect
    .element(modal.getByRole("button", { name: "Uploads", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(modal.getByRole("button", { name: /Inspect screenshot-0/ })).toBeVisible();
  await modal.getByRole("button", { name: "Agent outputs", exact: true }).click();
  await expect.element(modal.getByText("No agent outputs yet")).toBeVisible();
  await modal.getByRole("button", { name: "Images", exact: true }).click();
  await expect.element(modal.getByText("No matching agent outputs")).toBeVisible();
  await modal.getByRole("button", { name: "Uploads", exact: true }).click();
  await expect
    .element(modal.getByRole("button", { name: "Images", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(modal.getByRole("button", { name: /Inspect screenshot-0/ })).toBeVisible();
});
