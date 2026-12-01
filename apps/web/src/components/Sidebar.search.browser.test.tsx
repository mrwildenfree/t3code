import { createMemoryHistory } from "@tanstack/react-router";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  type AssetCreateUrlInput,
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
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import {
  closeAttachmentInspector,
  closeMediaGallery,
  useMediaGalleryStore,
} from "~/components/chat/mediaGalleryStore";
import { resolveSidebarMediaScope } from "~/components/sidebar/SidebarSearchMedia";
import * as primaryAuth from "~/environments/primary/auth";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const AT = "2026-03-17T19:12:28.000Z";
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function pngResponse() {
  const bytes = Uint8Array.from(atob(SAMPLE_PNG_BASE64), (ch) => ch.charCodeAt(0));
  return new Response(bytes, { status: 200, headers: { "content-type": "image/png" } });
}

function makeMediaItem(input: {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly isImage: boolean;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly usageCount?: number;
}): AttachmentLibraryGroupItem {
  return {
    groupKey: `group-${input.id}`,
    attachmentType: input.isImage ? "image" : "file",
    isImage: input.isImage,
    name: input.name,
    mimeType: input.mimeType,
    sizeBytes: 2048,
    fileAvailable: true,
    dimensions: input.isImage ? { width: 800, height: 600 } : null,
    attachmentId: ChatAttachmentId.make(input.id),
    latestUsedAt: AT,
    firstUsedAt: AT,
    usageCount: input.usageCount ?? 1,
    threadCount: input.usageCount ?? 1,
    latestUsage: {
      projectId: PROJECT_ID,
      projectTitle: "render",
      threadTitle: input.threadTitle,
      threadArchived: false,
      createdAt: AT,
      promptSnippet: `Inspect ${input.name}`,
      threadId: input.threadId,
      messageId: MessageId.make(`message-${input.id}`),
    },
  };
}

function sidebarSearchMediaScope() {
  return {
    [Symbol.dispose]() {
      closeAttachmentInspector();
      closeMediaGallery();
    },
  };
}

function mockUsagesRpc(items: ReadonlyArray<AttachmentLibraryGroupItem>) {
  return answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getAttachmentUsages,
    (payload: AttachmentLibraryGetUsagesInput) => {
      const matched = items.find((item) => item.groupKey === payload.groupKey) ?? items[0]!;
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
            displayThreadId: matched.latestUsage.threadId,
            sourceThreadId: matched.latestUsage.threadId,
            inherited: false,
            projectId: matched.latestUsage.projectId,
            projectTitle: matched.latestUsage.projectTitle,
            threadTitle: matched.latestUsage.threadTitle,
            threadArchived: false,
            threadBranch: "main",
            messageRole: "user" as const,
            createdBy: "user" as const,
            createdAt: AT,
            target: {
              kind: "sent-message" as const,
              turnItemId: TurnItemId.make(`turn-item-${matched.attachmentId}`),
              attachmentId: matched.attachmentId,
            },
            runId: RunId.make(`run-${matched.attachmentId}`),
            turnNumber: 1,
            promptSnippet: matched.latestUsage.promptSnippet,
            assistantReplySnippet: "Checked asset placement in the workspace.",
            runStatus: "completed" as const,
            editedFileCount: 1,
            toolCallCount: 2,
          },
        ],
      });
    },
  );
}

it("keeps the search query and results after opening a result", async () => {
  const first = threadWithHistory("search-first", 1);
  const second = threadWithHistory("search-second", 1);
  using _environment = installFakeEnvironment([first, second]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _auth = vi
    .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
    .mockResolvedValue({ status: "authenticated" });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${second.id}`] }),
  );
  await router.load();
  // AppRoot owns the application router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const search = screen.getByRole("combobox", { name: "Search threads" });
  const results = screen.getByRole("listbox", { name: "Thread search results" });
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  await userEvent.fill(search, "search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await expect.element(search).toHaveValue("search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);
});

it("reveals recent uploads across all media types when sidebar Search is focused", async () => {
  using _scope = sidebarSearchMediaScope();
  const thread = threadWithHistory("alpha-thread", 1);
  const items = [
    makeMediaItem({
      id: "hero",
      name: "hero-banner.png",
      mimeType: "image/png",
      isImage: true,
      threadId: thread.id,
      threadTitle: thread.title,
      usageCount: 2,
    }),
    makeMediaItem({
      id: "clip",
      name: "demo-clip.mov",
      mimeType: "application/octet-stream",
      isImage: false,
      threadId: thread.id,
      threadTitle: thread.title,
    }),
    makeMediaItem({
      id: "audio",
      name: "voice-note.m4a",
      mimeType: "application/octet-stream",
      isImage: false,
      threadId: thread.id,
      threadTitle: thread.title,
    }),
    makeMediaItem({
      id: "source",
      name: "handler.ts",
      mimeType: "video/mp2t",
      isImage: false,
      threadId: thread.id,
      threadTitle: thread.title,
    }),
    makeMediaItem({
      id: "notes",
      name: "design-notes.md",
      mimeType: "text/markdown",
      isImage: false,
      threadId: thread.id,
      threadTitle: thread.title,
    }),
  ];
  const recordedListInputs: Array<AttachmentLibraryListInput> = [];

  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    attachmentLibrary: true,
    onFetch: (url) => {
      if (url.pathname === "/api/assets/fake") return pngResponse();
      if (url.pathname === "/api/assets/markdown") {
        return new Response("# Design Notes\n\nAll uploadable types work.\n", {
          status: 200,
          headers: { "content-type": "text/markdown" },
        });
      }
      return null;
    },
  });
  using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, (payload: AssetCreateUrlInput) => {
    const assetPath =
      payload.resource._tag === "attachment" && payload.resource.attachmentId === "notes"
        ? "/api/assets/markdown"
        : "/api/assets/fake";
    return Effect.succeed({ relativeUrl: assetPath, expiresAt: 4_102_444_800_000 });
  });
  using _listRpc = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.listAttachments,
    (payload: AttachmentLibraryListInput) => {
      recordedListInputs.push(payload);
      const filtered = items.filter((item) => (payload.kind === "images" ? item.isImage : true));
      return Effect.succeed({
        items: filtered.slice(0, payload.limit ?? 6),
        nextCursor: null,
        totalCount: filtered.length,
        revision: 1,
      });
    },
  );
  using _usagesRpc = mockUsagesRpc(items);

  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _auth = vi
    .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
    .mockResolvedValue({ status: "authenticated" });

  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${thread.id}`);
  });

  const search = screen.getByRole("combobox", { name: "Search threads" });
  await userEvent.click(search);

  await expect.element(page.getByText("Recent uploads")).toBeVisible();
  expect(document.querySelector('[data-sidebar-search-media-dropdown="true"]')).not.toBeNull();
  await expect.element(search).toHaveAttribute("aria-expanded", "true");
  await expect.element(search).toHaveAttribute("aria-controls", "sidebar-search-media-dropdown");
  expect(recordedListInputs.some((entry) => entry.kind === "all" && entry.limit === 6)).toBe(true);
  await expect.element(page.getByRole("button", { name: /hero-banner\.png/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /demo-clip\.mov/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /voice-note\.m4a/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /handler\.ts/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /design-notes\.md/ })).toBeVisible();

  // Keyboard handoff: ArrowDown enters media tile grid, ArrowRight steps across row, Escape returns to Search input.
  await userEvent.keyboard("{ArrowDown}");
  const firstTile = document.querySelector<HTMLButtonElement>(
    '[data-sidebar-search-media-dropdown="true"] button[data-sidebar-search-media-tile="true"]',
  )!;
  await vi.waitFor(() => {
    expect(document.activeElement).toBe(firstTile);
  });
  await userEvent.keyboard("{ArrowRight}");
  const tiles = Array.from(
    document.querySelectorAll<HTMLButtonElement>(
      '[data-sidebar-search-media-dropdown="true"] button[data-sidebar-search-media-tile="true"]',
    ),
  );
  await vi.waitFor(() => {
    expect(document.activeElement).toBe(tiles[1]);
  });

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => {
    expect(document.querySelector('[data-sidebar-search-media-dropdown="true"]')).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Search threads");
  });
  await expect.element(search).toHaveAttribute("aria-expanded", "false");
  await expect.element(search).toHaveValue("");

  await userEvent.click(search);
  await expect.element(page.getByText("Recent uploads")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: /design-notes\.md/ }));
  await expect.element(page.getByText("Conversation moments")).toBeVisible();
  await expect.element(page.getByText("All uploadable types work.")).toBeVisible();
  await vi.waitFor(() => {
    expect(document.querySelector('[data-sidebar-search-media-dropdown="true"]')).toBeNull();
  });

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Conversation moments")).not.toBeInTheDocument();

  await userEvent.click(search);
  await expect.element(page.getByText("Recent uploads")).toBeVisible();
  const dropdown = document.querySelector<HTMLElement>(
    '[data-sidebar-search-media-dropdown="true"]',
  )!;
  const viewAllButton = Array.from(dropdown.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("View all"),
  )!;
  await userEvent.click(viewAllButton);

  await vi.waitFor(() => {
    expect(document.querySelector('[data-media-gallery-dialog="true"]')).not.toBeNull();
    expect(useMediaGalleryStore.getState().galleryModal.initialKind).toBe("all");
  });

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => {
    expect(document.querySelector('[data-media-gallery-dialog="true"]')).toBeNull();
  });
});

it("shows matching uploads above thread search results without altering thread listbox options", async () => {
  using _scope = sidebarSearchMediaScope();
  const heroThread = threadWithHistory("hero-thread", 1);
  const footerThread = threadWithHistory("footer-thread", 1);
  const items = [
    makeMediaItem({
      id: "hero",
      name: "hero-banner.png",
      mimeType: "image/png",
      isImage: true,
      threadId: heroThread.id,
      threadTitle: heroThread.title,
    }),
    makeMediaItem({
      id: "spec",
      name: "hero-spec.pdf",
      mimeType: "application/pdf",
      isImage: false,
      threadId: heroThread.id,
      threadTitle: heroThread.title,
    }),
    makeMediaItem({
      id: "footer",
      name: "footer-bg.png",
      mimeType: "image/png",
      isImage: true,
      threadId: footerThread.id,
      threadTitle: footerThread.title,
    }),
  ];
  const recordedListInputs: Array<AttachmentLibraryListInput> = [];

  using _environment = installFakeEnvironment([heroThread, footerThread], {
    acceptCommands: true,
    attachmentLibrary: true,
    onFetch: (url) => (url.pathname === "/api/assets/fake" ? pngResponse() : null),
  });
  using _assetRpc = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
  );
  using _listRpc = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.listAttachments,
    (payload: AttachmentLibraryListInput) => {
      recordedListInputs.push(payload);
      const filtered = items.filter((item) => {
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
      return Effect.succeed({
        items: filtered.slice(0, payload.limit ?? 6),
        nextCursor: null,
        totalCount: filtered.length,
        revision: 1,
      });
    },
  );
  using _usagesRpc = mockUsagesRpc(items);

  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _auth = vi
    .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
    .mockResolvedValue({ status: "authenticated" });

  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${footerThread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${footerThread.id}`);
  });

  const search = screen.getByRole("combobox", { name: "Search threads" });
  const results = screen.getByRole("listbox", { name: "Thread search results" });

  await userEvent.click(search);
  await expect.element(page.getByText("Recent uploads")).toBeVisible();

  await userEvent.fill(search, "hero");

  await vi.waitFor(() => {
    expect(document.querySelector('[data-sidebar-search-media-dropdown="true"]')).toBeNull();
    expect(document.querySelector('[data-sidebar-search-media-results="true"]')).not.toBeNull();
    expect(
      recordedListInputs.some(
        (entry) => entry.kind === "all" && entry.query === "hero" && entry.limit === 6,
      ),
    ).toBe(true);
  });

  await expect.element(page.getByText("Uploads", { exact: true })).toBeVisible();
  await expect.element(results.getByRole("option")).toHaveLength(1);
  await expect.element(page.getByRole("button", { name: /hero-spec\.pdf/ })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: /hero-spec\.pdf/ }));
  await expect.element(page.getByText("Conversation moments")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Conversation moments")).not.toBeInTheDocument();

  const mediaSection = document.querySelector<HTMLElement>(
    '[data-sidebar-search-media-results="true"]',
  )!;
  const viewAllButton = Array.from(mediaSection.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("View all"),
  )!;
  await userEvent.click(viewAllButton);

  await vi.waitFor(() => {
    expect(document.querySelector('[data-media-gallery-dialog="true"]')).not.toBeNull();
  });
  await expect.element(page.getByLabelText("Search uploads")).toHaveValue("hero");

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => {
    expect(document.querySelector('[data-media-gallery-dialog="true"]')).toBeNull();
  });
});

it("resolves sidebar media scope accurately across multi-project and multi-environment selections", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const p1 = ProjectId.make("proj-1");
  const p2 = ProjectId.make("proj-2");
  const serverConfigWithLibrary = {
    environment: { capabilities: { attachmentLibrary: true } },
  } as unknown as EnvironmentServerConfig;
  const serverConfigWithoutLibrary = {
    environment: { capabilities: { attachmentLibrary: false } },
  } as unknown as EnvironmentServerConfig;

  const environments = [
    { environmentId: envA, serverConfig: serverConfigWithLibrary },
    { environmentId: envB, serverConfig: serverConfigWithLibrary },
  ];
  const readableEnvironmentIds = new Set([envA, envB]);

  expect(
    resolveSidebarMediaScope({
      environments,
      readableEnvironmentIds,
      primaryEnvironmentId: envA,
      scopedProjectRefs: [
        { environmentId: envA, projectId: p2 },
        { environmentId: envA, projectId: p1 },
      ],
      activeEnvironmentId: envA,
    }),
  ).toEqual({ environmentId: envA, projectIds: [p1, p2] });

  expect(
    resolveSidebarMediaScope({
      environments,
      readableEnvironmentIds,
      primaryEnvironmentId: envA,
      scopedProjectRefs: [
        { environmentId: envA, projectId: p1 },
        { environmentId: envB, projectId: p2 },
      ],
      activeEnvironmentId: envA,
    }),
  ).toBeNull();

  expect(
    resolveSidebarMediaScope({
      environments: [
        { environmentId: envA, serverConfig: serverConfigWithLibrary },
        { environmentId: envB, serverConfig: serverConfigWithoutLibrary },
      ],
      readableEnvironmentIds,
      primaryEnvironmentId: envA,
      scopedProjectRefs: [{ environmentId: envB, projectId: p2 }],
      activeEnvironmentId: envA,
    }),
  ).toBeNull();
});
