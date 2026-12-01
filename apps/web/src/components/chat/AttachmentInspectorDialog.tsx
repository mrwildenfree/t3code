import {
  attachmentLibraryFileLabel,
  attachmentLibraryMediaKind,
  canRenderAttachmentInlineDocument,
} from "@t3tools/client-runtime/state/attachment-library";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type AttachmentLibraryGetUsagesResult,
  type AttachmentLibraryGroupItem,
  type AttachmentLibraryUsage,
  type EnvironmentId,
} from "@t3tools/contracts";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import { fileIconPathForMimeType } from "@t3tools/shared/mediaPreview";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  FileTextIcon,
  FolderIcon,
  GitBranchIcon,
  ImageOffIcon,
  Maximize2Icon,
  WrenchIcon,
} from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { resolveAssetUrl, useAssetUrlRefresh, useAssetUrlState } from "../../assets/assetUrls";
import { isEditableFocused } from "../../lib/editableFocus";
import { formatBytes } from "../../lib/formatBytes";
import { useTheme } from "../../hooks/useTheme";
import { readPreparedConnection } from "../../state/session";
import { assetEnvironment } from "../../state/assets";
import { useTurnItemDetail } from "../../state/queries";
import { useProject } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { buildThreadRouteParams } from "../../threadRoutes";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { FileSurfaceLoading } from "../files/fileSurfaceChrome";
import { AttachmentFilePreview } from "../files/AttachmentFilePreview";
import { InlineAudioPreview } from "../files/InlineAudioPreview";
import { AttachmentImage } from "../media/AttachmentImage";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import { ProjectFavicon } from "../ProjectFavicon";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { attachmentGalleryAsset, attachmentGalleryToolLabel } from "./attachmentGalleryAssets";
import { McpAppFrame } from "./McpAppFrame";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import {
  type AttachmentInspectorFilters,
  closeAttachmentInspector,
  closeMediaGallery,
  stepAttachmentInspector,
  useMediaGalleryStore,
} from "./mediaGalleryStore";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { requestThreadMessageJump } from "./threadMessageJumpStore";
import { useAttachmentLibraryVisibility } from "./useAttachmentLibraryVisibility";

const USAGES_PAGE_SIZE = 20;

interface UsagesFetchState {
  readonly requestKey: string;
  readonly activationId: number;
  readonly result: AttachmentLibraryGetUsagesResult | null;
  readonly error: string | null;
  readonly loadMoreError: string | null;
  readonly loadMoreCursorExpired: boolean;
}

function UsageMomentCard({
  environmentId,
  usage,
  onJump,
}: {
  readonly environmentId: EnvironmentId;
  readonly usage: AttachmentLibraryUsage;
  readonly onJump: (usage: AttachmentLibraryUsage) => void;
}) {
  const gt = useGT();
  const project = useProject({ environmentId, projectId: usage.projectId });
  const hasWorkMetrics = usage.editedFileCount > 0 || usage.toolCallCount > 0;

  return (
    <div
      data-usage-occurrence-key={usage.occurrenceKey}
      className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-card/60 p-3"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md bg-muted/50 text-muted-foreground">
          {project ? (
            <ProjectFavicon project={project} className="size-3.5" />
          ) : (
            <FolderIcon className="size-3.5" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
              {usage.threadTitle}
            </p>
            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
              <RelativeTime timestamp={usage.createdAt} />
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
            <span className="truncate">{usage.projectTitle}</span>
            {usage.threadBranch ? (
              <span className="inline-flex min-w-0 items-center gap-1 truncate text-muted-foreground/85">
                <GitBranchIcon className="size-2.5 shrink-0" />
                <span className="truncate">{usage.threadBranch}</span>
              </span>
            ) : null}
            {usage.threadArchived ? (
              <Badge size="sm" variant="outline">
                <T>Archived</T>
              </Badge>
            ) : null}
            {usage.inherited ? (
              <Badge size="sm" variant="secondary">
                <T>Inherited</T>
              </Badge>
            ) : null}
          </div>
        </div>
      </div>

      {usage.toolName ? (
        <p className="text-xs text-muted-foreground">
          {gt("Produced by {tool}", { tool: attachmentGalleryToolLabel(usage.toolName) })}
        </p>
      ) : usage.promptSnippet ? (
        <p className="line-clamp-3 text-xs leading-relaxed text-foreground/90">
          {usage.promptSnippet}
        </p>
      ) : (
        <p className="text-xs italic text-muted-foreground">
          <T>Shared without message text</T>
        </p>
      )}

      {usage.assistantReplySnippet ? (
        <div className="border-s-2 border-border/80 ps-2.5">
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {usage.assistantReplySnippet}
          </p>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground tabular-nums">
          {usage.createdBy !== "user" ? (
            <span>{usage.createdBy === "agent" ? gt("Agent") : gt("System")}</span>
          ) : null}
          {hasWorkMetrics ? (
            <span className="inline-flex items-center gap-2">
              {usage.editedFileCount > 0 ? (
                <span className="inline-flex items-center gap-1">
                  <FileTextIcon className="size-3" />
                  {gt("{count, plural, one {{count} file} other {{count} files}}", {
                    count: usage.editedFileCount,
                  })}
                </span>
              ) : null}
              {usage.toolCallCount > 0 ? (
                <span className="inline-flex items-center gap-1">
                  <WrenchIcon className="size-3" />
                  {gt("{count, plural, one {{count} tool} other {{count} tools}}", {
                    count: usage.toolCallCount,
                  })}
                </span>
              ) : null}
            </span>
          ) : null}
        </div>

        <Button size="xs" variant="secondary" onClick={() => onJump(usage)}>
          <span>
            <T>Jump to moment</T>
          </span>
          <ArrowRightIcon aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

function GalleryMcpAppPreview({
  environmentId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: AttachmentLibraryGroupItem;
}) {
  const output = item.toolOutput;
  const target =
    output?.kind === "mcp-app"
      ? {
          environmentId,
          threadId: output.threadId,
          itemId: output.turnItemId,
          revision: item.latestUsedAt,
        }
      : null;
  const detail = useTurnItemDetail(target);
  const tool = detail.data?.item;
  const app = tool?.type === "dynamic_tool" ? mcpAppFromToolItem(tool) : undefined;
  if (!target || !app || app.attachmentId !== item.attachmentId) {
    return detail.isPending ? (
      <FileSurfaceLoading />
    ) : (
      <p className="p-4 text-xs text-muted-foreground">
        <T>Preview unavailable</T>
      </p>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <McpAppFrame
        {...target}
        conversationThreadId={item.latestUsage.threadId}
        app={app}
        onSendMessage={undefined}
        readOnly
      />
    </div>
  );
}

function AttachmentPreviewStage({
  environmentId,
  item,
  onExpandImage,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: AttachmentLibraryGroupItem;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const [imageErrorSrc, setImageErrorSrc] = useState<string | null>(null);
  const mediaKind = attachmentLibraryMediaKind(item);
  const previewKind = mediaKind === "file" ? filePreviewKind(item) : null;
  const inlineResource = item.fileAvailable ? attachmentGalleryAsset(item, "inline") : null;
  const output = item.toolOutput;
  const assetState = useAssetUrlState(
    item.fileAvailable &&
      (mediaKind === "image" || mediaKind === "video" || output?.kind === "html-render")
      ? environmentId
      : null,
    inlineResource,
  );
  const refreshUrl = useAssetUrlRefresh(environmentId, inlineResource);
  const assetUrl = assetState._tag === "Success" ? assetState.url : null;

  if (!item.fileAvailable) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-muted-foreground">
        <ImageOffIcon className="size-8 opacity-70" />
        <p className="text-sm font-medium text-foreground">
          <T>Attachment file is no longer on disk</T>
        </p>
        <p className="max-w-xs text-xs text-muted-foreground">
          {item.toolOutput ? (
            <T>You can still jump to the producing tool.</T>
          ) : (
            <T>Conversation history for this upload is still searchable on the right.</T>
          )}
        </p>
      </div>
    );
  }

  if (output?.kind === "html-render") {
    return assetUrl ? (
      <HtmlRenderDocument
        src={assetUrl}
        title={output.title}
        threadRef={{ environmentId, threadId: output.threadId }}
        className="block min-h-0 w-full flex-1"
        containScroll
      />
    ) : assetState._tag === "Failure" ? (
      <p className="p-4 text-xs text-muted-foreground">
        <T>Preview unavailable</T>
      </p>
    ) : (
      <FileSurfaceLoading />
    );
  }

  if (output?.kind === "mcp-app") {
    return <GalleryMcpAppPreview environmentId={environmentId} item={item} />;
  }

  if (mediaKind === "image") {
    const failed =
      assetState._tag === "Failure" || (assetUrl !== null && imageErrorSrc === assetUrl);
    if (failed) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-muted-foreground">
          <ImageOffIcon className="size-7 opacity-70" />
          <p className="text-xs">
            <T>Could not load preview</T>
          </p>
          <Button size="xs" variant="outline" onClick={refreshUrl}>
            <T>Retry</T>
          </Button>
        </div>
      );
    }
    if (!assetUrl) {
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center p-4">
          <Skeleton className="h-48 w-64" />
        </div>
      );
    }
    return (
      <button
        type="button"
        aria-label={gt("Expand {name}", { name: item.name })}
        onClick={() =>
          onExpandImage({
            index: 0,
            images: [
              {
                src: assetUrl,
                name: item.name,
                mimeType: item.mimeType,
              },
            ],
          })
        }
        className="flex min-h-0 w-full flex-1 cursor-zoom-in items-center justify-center p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <AttachmentImage
          name={item.name}
          mimeType={item.mimeType}
          src={assetUrl}
          alt={item.name}
          onError={() => setImageErrorSrc(assetUrl)}
          className="max-h-full max-w-full rounded-lg object-contain shadow-xs/5"
        />
      </button>
    );
  }

  if (mediaKind === "video") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-3">
        <MediaVideoPlayer
          src={assetUrl}
          sourceFailed={assetState._tag === "Failure"}
          label={item.name}
          preload="metadata"
          className="flex max-h-full w-full items-center justify-center"
          videoClassName="max-h-full w-full rounded-lg object-contain"
          stateClassName="flex h-48 w-full flex-col items-center justify-center gap-2 rounded-lg bg-black/90 p-4 text-white"
          onRetry={refreshUrl}
        />
      </div>
    );
  }

  if (mediaKind === "audio") {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6">
        <InlineAudioPreview
          name={item.name}
          variant="bubble"
          environmentId={environmentId}
          resource={{
            _tag: "attachment",
            attachmentId: item.attachmentId,
            fileName: item.name,
            mimeType: item.mimeType,
            disposition: "inline",
          }}
        />
      </div>
    );
  }

  const canEmbedPreview =
    previewKind !== null &&
    previewKind !== "unsupported" &&
    (previewKind !== "pdf" || canRenderAttachmentInlineDocument(item.attachmentId, "pdf"));

  if (canEmbedPreview) {
    return (
      <div
        data-attachment-embedded-preview="true"
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <AttachmentFilePreview
          key={`${environmentId}:${item.attachmentId}`}
          name={item.name}
          mimeType={item.mimeType}
          sizeBytes={item.sizeBytes}
          asset={{ environmentId, attachmentId: item.attachmentId }}
          embedded
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center">
      <span className="flex size-12 items-center justify-center rounded-xl border border-border/70 bg-background/80 shadow-xs/5">
        <PierreEntryIcon
          pathValue={fileIconPathForMimeType(item.name, item.mimeType)}
          kind="file"
          theme={resolvedTheme}
        />
      </span>
      <div className="min-w-0 max-w-full space-y-0.5">
        <p className="truncate text-sm font-medium text-foreground">{item.name}</p>
        <p className="text-xs text-muted-foreground tabular-nums">
          {item.mimeType} · {formatBytes(item.sizeBytes)}
        </p>
        <p className="pt-1 text-2xs text-muted-foreground">
          <T>Download to open in another app.</T>
        </p>
      </div>
    </div>
  );
}

function handleInspectorStepKeyDown(
  event: KeyboardEvent | ReactKeyboardEvent<HTMLDivElement>,
  expandedImageOpen: boolean,
): void {
  if (expandedImageOpen) return;
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  if (isEditableFocused()) return;
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    active.closest('[data-attachment-inspector="true"]') !== null &&
    active.closest(
      'video, audio, iframe, [role="slider"], [role="tab"], [role="treeitem"], [role="gridcell"], [data-attachment-embedded-preview="true"] [role="region"]',
    ) !== null
  ) {
    return;
  }
  if (event.key === "ArrowLeft") {
    event.preventDefault();
    event.stopPropagation();
    stepAttachmentInspector(-1);
  } else if (event.key === "ArrowRight") {
    event.preventDefault();
    event.stopPropagation();
    stepAttachmentInspector(1);
  }
}

export function AttachmentInspectorDialog() {
  const inspector = useMediaGalleryStore((store) => store.inspector);
  if (!inspector) return null;
  const activeItem = inspector.items[inspector.selectedIndex];
  if (!activeItem) return null;

  return (
    <AttachmentInspectorDialogContent
      key={inspector.environmentId}
      environmentId={inspector.environmentId}
      items={inspector.items}
      selectedIndex={inspector.selectedIndex}
      filters={inspector.filters}
      item={activeItem}
    />
  );
}

function AttachmentInspectorDialogContent({
  environmentId,
  items,
  selectedIndex,
  filters,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<AttachmentLibraryGroupItem>;
  readonly selectedIndex: number;
  readonly filters?: AttachmentInspectorFilters | undefined;
  readonly item: AttachmentLibraryGroupItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const getAttachmentUsages = useAtomQueryRunner(orchestrationEnvironment.getAttachmentUsages, {
    reportFailure: false,
    refresh: true,
  });
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const {
    ready: hiddenTagsReady,
    hiddenTags: effectiveHiddenTags,
    anyEnvironmentHiding,
    excludeThreadIds,
    visibleDelegatedThreadIds,
    visibilityKey,
  } = useAttachmentLibraryVisibility(environmentId, filters?.hiddenTags);
  const narrowingProjectIds =
    filters?.projectIds && filters.projectIds.length > 0
      ? filters.projectIds
      : filters?.projectId
        ? [filters.projectId]
        : null;
  const hasNarrowingFilter =
    filters !== undefined &&
    ((narrowingProjectIds !== null && narrowingProjectIds.length > 0) || !filters.includeArchived);
  const [broadenedGroupKey, setBroadenedGroupKey] = useState<string | null>(null);
  const useAllEnvironmentUses = broadenedGroupKey === item.groupKey;
  const activeProjectIds =
    hasNarrowingFilter && !useAllEnvironmentUses ? narrowingProjectIds : null;
  const activeIncludeArchived =
    hasNarrowingFilter && !useAllEnvironmentUses ? (filters?.includeArchived ?? true) : true;
  const source = filters?.source ?? "uploads";
  const scopeKey = `${source}\0${activeProjectIds?.join(",") ?? ""}\0${activeIncludeArchived ? "1" : "0"}\0${visibilityKey}`;

  const [expandedImage, setExpandedImage] = useState<{
    readonly groupKey: string;
    readonly preview: ExpandedImagePreview;
  } | null>(null);
  const [downloadingGroupKey, setDownloadingGroupKey] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const baseUsagesKey = `${environmentId}\0${item.groupKey}\0${scopeKey}`;
  const usagesRequestKey = `${baseUsagesKey}\0${hiddenTagsReady ? "1" : "0"}\0${reloadNonce}`;
  const [usagesCursorRecovery, setUsagesCursorRecovery] = useState<{
    readonly baseKey: string;
    readonly attempts: number;
  }>({ baseKey: "", attempts: 0 });
  const usagesRecoveryAttempts =
    usagesCursorRecovery.baseKey === baseUsagesKey ? usagesCursorRecovery.attempts : 0;
  const [settledVisibility, setSettledVisibility] = useState<{
    readonly groupKey: string;
    readonly visibilityKey: string;
  } | null>(null);
  const [usagesState, setUsagesState] = useState<UsagesFetchState>({
    requestKey: "",
    activationId: 0,
    result: null,
    error: null,
    loadMoreError: null,
    loadMoreCursorExpired: false,
  });
  const [loadingMoreState, setLoadingMoreState] = useState<{
    readonly requestKey: string;
    readonly activationId: number;
  } | null>(null);
  const activationIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const projectScopeInput = () =>
    activeProjectIds !== null
      ? activeProjectIds.length === 1
        ? { projectId: activeProjectIds[0]! }
        : { projectIds: activeProjectIds }
      : {};

  const visibilityInput = () => ({
    ...(effectiveHiddenTags !== null ? { hiddenTags: effectiveHiddenTags } : {}),
    ...(anyEnvironmentHiding ? { anyEnvironmentHiding: true } : {}),
    ...(excludeThreadIds.length > 0 ? { excludeThreadIds } : {}),
    ...(visibleDelegatedThreadIds.length > 0 ? { visibleDelegatedThreadIds } : {}),
  });

  const loadUsagesForKey = useEffectEvent(
    (requestKey: string, activationId: number, controller: AbortController) => {
      const requestGroupKey = item.groupKey;
      const requestVisibilityKey = visibilityKey;
      void getAttachmentUsages(
        {
          environmentId,
          input: {
            groupKey: requestGroupKey,
            ...(source === "agent" ? { source } : {}),
            ...projectScopeInput(),
            includeArchived: activeIncludeArchived,
            ...visibilityInput(),
            fallbackAttachmentId: item.attachmentId,
            limit: USAGES_PAGE_SIZE,
          },
        },
        { signal: controller.signal },
      ).then((result) => {
        if (controller.signal.aborted || activationIdRef.current !== activationId) return;
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setUsagesState({
            requestKey,
            activationId,
            result: null,
            error: thrownErrorMessage(failure, m) ?? gt("Could not load upload usages."),
            loadMoreError: null,
            loadMoreCursorExpired: false,
          });
          return;
        }
        setSettledVisibility({ groupKey: requestGroupKey, visibilityKey: requestVisibilityKey });
        setUsagesState({
          requestKey,
          activationId,
          result: result.value,
          error: null,
          loadMoreError: null,
          loadMoreCursorExpired: false,
        });
      });
    },
  );

  // Load paginated usages whenever the inspected group, scope, hidden tags, or retry nonce change.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches attachment usage occurrences for the selected asset group with cleanup cancellation
  useEffect(() => {
    const activationId = activationIdRef.current + 1;
    activationIdRef.current = activationId;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    if (!hiddenTagsReady) {
      return () => {
        controller.abort();
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      };
    }
    loadUsagesForKey(usagesRequestKey, activationId, controller);
    return () => {
      controller.abort();
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    };
  }, [usagesRequestKey, hiddenTagsReady]);

  const activeUsagesResult =
    usagesState.requestKey === usagesRequestKey ? usagesState.result : null;
  const activeUsagesError = usagesState.requestKey === usagesRequestKey ? usagesState.error : null;
  const activeLoadMoreError =
    usagesState.requestKey === usagesRequestKey ? usagesState.loadMoreError : null;
  const activeLoadMoreCursorExpired =
    usagesState.requestKey === usagesRequestKey && usagesState.loadMoreCursorExpired;
  const loadingUsages = !hiddenTagsReady || usagesState.requestKey !== usagesRequestKey;
  const loadingMoreUsages =
    loadingMoreState !== null &&
    loadingMoreState.requestKey === usagesRequestKey &&
    loadingMoreState.activationId === usagesState.activationId;
  const revalidatingAfterVisibilityChange =
    loadingUsages &&
    settledVisibility !== null &&
    settledVisibility.groupKey === item.groupKey &&
    settledVisibility.visibilityKey !== visibilityKey;
  const retryingAfterError =
    loadingUsages &&
    usagesState.error !== null &&
    usagesState.requestKey.startsWith(`${environmentId}\0${item.groupKey}\0`);
  const previewBlocked =
    activeUsagesError !== null ||
    revalidatingAfterVisibilityChange ||
    retryingAfterError ||
    (!loadingUsages && activeUsagesResult !== null && activeUsagesResult.totalUsages === 0);

  const matchedUsage =
    activeUsagesResult?.usages.find((usage) => usage.attachmentId === item.attachmentId) ?? null;
  const keepSelectedCardMedia =
    activeUsagesResult !== null &&
    (matchedUsage
      ? matchedUsage.fileAvailable || !activeUsagesResult.fileAvailable
      : item.fileAvailable && activeUsagesResult.representativeAttachmentId === item.attachmentId);

  const displayItem: AttachmentLibraryGroupItem =
    activeUsagesResult !== null
      ? keepSelectedCardMedia
        ? {
            ...item,
            groupKey: activeUsagesResult.groupKey,
            fileAvailable: matchedUsage
              ? matchedUsage.fileAvailable
              : activeUsagesResult.fileAvailable,
            dimensions: activeUsagesResult.dimensions ?? item.dimensions,
            ...(activeUsagesResult.toolOutput ? { toolOutput: activeUsagesResult.toolOutput } : {}),
            usageCount: activeUsagesResult.totalUsages,
            threadCount: activeUsagesResult.totalThreads,
          }
        : {
            ...item,
            groupKey: activeUsagesResult.groupKey,
            attachmentId: activeUsagesResult.representativeAttachmentId,
            attachmentType: activeUsagesResult.attachmentType,
            isImage: activeUsagesResult.isImage,
            name: activeUsagesResult.name,
            mimeType: activeUsagesResult.mimeType,
            sizeBytes: activeUsagesResult.sizeBytes,
            fileAvailable: activeUsagesResult.fileAvailable,
            dimensions: activeUsagesResult.dimensions,
            ...(activeUsagesResult.toolOutput ? { toolOutput: activeUsagesResult.toolOutput } : {}),
            usageCount: activeUsagesResult.totalUsages,
            threadCount: activeUsagesResult.totalThreads,
          }
      : item;

  const activeExpandedImage =
    !previewBlocked &&
    (expandedImage?.groupKey === item.groupKey || expandedImage?.groupKey === displayItem.groupKey)
      ? expandedImage.preview
      : null;
  const downloading =
    downloadingGroupKey === item.groupKey || downloadingGroupKey === displayItem.groupKey;

  const inlineAssetState = useAssetUrlState(
    !previewBlocked && displayItem.isImage && displayItem.fileAvailable ? environmentId : null,
    !previewBlocked && displayItem.isImage && displayItem.fileAvailable
      ? attachmentGalleryAsset(displayItem, "inline")
      : null,
  );
  const inlineImageUrl = inlineAssetState._tag === "Success" ? inlineAssetState.url : null;

  // Keyboard ArrowLeft / ArrowRight steps through loaded gallery items while inspecting.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes Left/Right arrow navigation across inspected assets while no zoom overlay or input is active
  useEffect(() => {
    const expandedOpen = activeExpandedImage !== null;
    if (expandedOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      handleInspectorStepKeyDown(event, false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeExpandedImage]);

  const handleLoadMoreUsages = () => {
    const nextCursor = activeUsagesResult?.nextCursor;
    if (!nextCursor || loadingMoreUsages || !activeUsagesResult) return;
    const requestKeyAtSend = usagesRequestKey;
    const activationIdAtSend = usagesState.activationId;
    const controller = abortControllerRef.current;
    setLoadingMoreState({ requestKey: requestKeyAtSend, activationId: activationIdAtSend });
    setUsagesState((current) =>
      current.requestKey === requestKeyAtSend && current.activationId === activationIdAtSend
        ? { ...current, loadMoreError: null, loadMoreCursorExpired: false }
        : current,
    );
    void getAttachmentUsages(
      {
        environmentId,
        input: {
          groupKey: activeUsagesResult.groupKey,
          ...(source === "agent" ? { source } : {}),
          ...projectScopeInput(),
          includeArchived: activeIncludeArchived,
          ...visibilityInput(),
          fallbackAttachmentId: activeUsagesResult.representativeAttachmentId,
          limit: USAGES_PAGE_SIZE,
          cursor: nextCursor,
        },
      },
      controller ? { signal: controller.signal } : undefined,
    ).then((result) => {
      if (controller?.signal.aborted || activationIdRef.current !== activationIdAtSend) {
        return;
      }
      setLoadingMoreState((current) =>
        current !== null &&
        current.requestKey === requestKeyAtSend &&
        current.activationId === activationIdAtSend
          ? null
          : current,
      );
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        const tag =
          typeof failure === "object" && failure !== null && "_tag" in failure
            ? failure._tag
            : null;
        const isExpired = tag === "AttachmentLibraryCursorExpiredError";
        if (isExpired && usagesRecoveryAttempts < 1) {
          setUsagesCursorRecovery({
            baseKey: baseUsagesKey,
            attempts: usagesRecoveryAttempts + 1,
          });
          setReloadNonce((count) => count + 1);
          return;
        }
        setUsagesState((current) =>
          current.requestKey === requestKeyAtSend &&
          current.activationId === activationIdAtSend &&
          current.result?.nextCursor === nextCursor
            ? {
                ...current,
                loadMoreError: thrownErrorMessage(failure, m) ?? gt("Could not load more usages."),
                loadMoreCursorExpired: isExpired,
              }
            : current,
        );
        return;
      }
      setUsagesState((current) => {
        if (
          current.requestKey !== requestKeyAtSend ||
          current.activationId !== activationIdAtSend
        ) {
          return current;
        }
        if (current.result && current.result.nextCursor !== nextCursor) {
          return current;
        }
        if (!current.result) {
          return {
            requestKey: requestKeyAtSend,
            activationId: activationIdAtSend,
            result: result.value,
            error: null,
            loadMoreError: null,
            loadMoreCursorExpired: false,
          };
        }
        const merged = new Map(current.result.usages.map((usage) => [usage.occurrenceKey, usage]));
        for (const nextUsage of result.value.usages) {
          merged.set(nextUsage.occurrenceKey, nextUsage);
        }
        return {
          requestKey: requestKeyAtSend,
          activationId: activationIdAtSend,
          result: {
            ...result.value,
            usages: [...merged.values()],
          },
          error: null,
          loadMoreError: null,
          loadMoreCursorExpired: false,
        };
      });
    });
  };

  const handleDownload = async () => {
    if (previewBlocked || !displayItem.fileAvailable || downloading) return;
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      toastManager.add({ type: "error", title: gt("The environment is not connected.") });
      return;
    }
    const targetGroupKey = displayItem.groupKey;
    const targetName = displayItem.name;
    const failDownload = (description: string) => {
      setDownloadingGroupKey((current) => (current === targetGroupKey ? null : current));
      toastManager.add({
        type: "error",
        title: gt("Could not download {name}", { name: targetName }),
        description,
      });
    };
    setDownloadingGroupKey(targetGroupKey);
    const signed = await createAssetUrl({
      environmentId,
      input: {
        resource: attachmentGalleryAsset(displayItem, "attachment"),
      },
    });
    if (signed._tag === "Failure") {
      const failure = squashAtomCommandFailure(signed);
      failDownload(thrownErrorMessage(failure, m) ?? gt("The attachment is unavailable."));
      return;
    }
    const url = resolveAssetUrl(connection.httpBaseUrl, signed.value.relativeUrl);
    if (url === null) {
      failDownload(gt("The environment returned an invalid attachment URL."));
      return;
    }
    try {
      const response = await fetch(url);
      if (!response.ok) {
        failDownload(gt("The file could not be loaded. Try again."));
        return;
      }
      // Blob downloads keep desktop's custom app scheme from navigating to an external browser.
      const blob = await response.blob();
      const downloadUrl = URL.createObjectURL(blob);
      setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
      const anchor = document.createElement("a");
      anchor.href = downloadUrl;
      anchor.download = targetName;
      anchor.click();
      setDownloadingGroupKey((current) => (current === targetGroupKey ? null : current));
    } catch (error) {
      failDownload(thrownErrorMessage(error, m) ?? gt("The attachment is unavailable."));
    }
  };

  const handleJump = (usage: AttachmentLibraryUsage) => {
    closeAttachmentInspector();
    closeMediaGallery();
    requestThreadMessageJump({
      environmentId,
      threadId: usage.displayThreadId,
      target: usage.target,
      archivedThread: usage.threadArchived,
    });
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId: usage.displayThreadId }),
    });
  };

  const canStepPrev = selectedIndex > 0;
  const canStepNext = selectedIndex < items.length - 1;
  const resolvedUsageCount = activeUsagesResult?.totalUsages ?? displayItem.usageCount;
  const resolvedThreadCount = activeUsagesResult?.totalThreads ?? displayItem.threadCount;

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) closeAttachmentInspector();
        }}
      >
        <DialogPopup
          data-app-modal="true"
          data-attachment-inspector="true"
          onKeyDown={(event) => handleInspectorStepKeyDown(event, activeExpandedImage !== null)}
          className="sm:max-w-5xl max-h-[88dvh] overflow-hidden"
        >
          <div className="flex min-h-0 flex-1 flex-col gap-4 p-5 sm:p-6">
            <div className="flex items-start justify-between gap-4 pe-8">
              <div className="min-w-0 space-y-0.5">
                <DialogTitle>
                  <span className="block truncate text-base font-semibold">{displayItem.name}</span>
                </DialogTitle>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {attachmentLibraryFileLabel(displayItem, m)}
                  {displayItem.dimensions
                    ? ` · ${displayItem.dimensions.width} × ${displayItem.dimensions.height}`
                    : ""}
                  {" · "}
                  {gt("{count, plural, one {{count} use} other {{count} uses}}", {
                    count: resolvedUsageCount,
                  })}
                  {" · "}
                  {gt("{count, plural, one {{count} thread} other {{count} threads}}", {
                    count: resolvedThreadCount,
                  })}
                </p>
              </div>
            </div>

            <div className="grid min-h-0 flex-1 grid-cols-1 gap-5 overflow-hidden md:grid-cols-[minmax(0,1.25fr)_minmax(20rem,1fr)]">
              <div className="flex min-h-0 flex-col gap-3">
                <div className="flex h-[min(44dvh,22rem)] min-h-56 w-full flex-col overflow-hidden rounded-xl border border-border/70 bg-muted/25 md:h-[min(54dvh,29rem)]">
                  {previewBlocked ? (
                    <div
                      data-attachment-preview-blocked="true"
                      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-muted-foreground"
                    >
                      <ImageOffIcon className="size-8 opacity-70" />
                      <p className="text-sm font-medium text-foreground">
                        <T>This upload is no longer visible.</T>
                      </p>
                      {activeUsagesError ? (
                        <p className="max-w-xs text-xs text-muted-foreground">
                          {activeUsagesError}
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <AttachmentPreviewStage
                      key={`${displayItem.groupKey}:${displayItem.attachmentId}`}
                      environmentId={environmentId}
                      item={displayItem}
                      onExpandImage={(preview) =>
                        setExpandedImage({ groupKey: displayItem.groupKey, preview })
                      }
                    />
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canStepPrev}
                      aria-label={gt("Previous upload")}
                      onClick={() => stepAttachmentInspector(-1)}
                    >
                      <ChevronLeftIcon aria-hidden="true" />
                      <span>
                        <T>Prev</T>
                      </span>
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canStepNext}
                      aria-label={gt("Next upload")}
                      onClick={() => stepAttachmentInspector(1)}
                    >
                      <span>
                        <T>Next</T>
                      </span>
                      <ChevronRightIcon aria-hidden="true" />
                    </Button>
                    <span className="px-1 text-2xs text-muted-foreground tabular-nums">
                      {selectedIndex + 1} / {items.length}
                    </span>
                  </div>

                  {!previewBlocked ? (
                    <div className="flex items-center gap-1.5">
                      {displayItem.isImage && displayItem.fileAvailable && inlineImageUrl ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            setExpandedImage({
                              groupKey: displayItem.groupKey,
                              preview: {
                                index: 0,
                                images: [
                                  {
                                    src: inlineImageUrl,
                                    name: displayItem.name,
                                    mimeType: displayItem.mimeType,
                                  },
                                ],
                              },
                            })
                          }
                        >
                          <Maximize2Icon aria-hidden="true" />
                          <span>
                            <T>Zoom</T>
                          </span>
                        </Button>
                      ) : null}
                      {displayItem.fileAvailable ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={downloading}
                          onClick={() => {
                            void handleDownload();
                          }}
                        >
                          <DownloadIcon aria-hidden="true" />
                          <span>
                            <T>Download</T>
                          </span>
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      <T>Conversation moments</T>
                    </h3>
                    {hasNarrowingFilter ? (
                      <Button
                        size="xs"
                        variant={useAllEnvironmentUses ? "secondary" : "outline"}
                        aria-pressed={useAllEnvironmentUses}
                        onClick={() =>
                          setBroadenedGroupKey((current) =>
                            current === item.groupKey ? null : item.groupKey,
                          )
                        }
                      >
                        <T>All uses</T>
                      </Button>
                    ) : null}
                  </div>
                  <span className="text-2xs text-muted-foreground tabular-nums">
                    {gt("{count, plural, one {{count} use} other {{count} uses}}", {
                      count: resolvedUsageCount,
                    })}
                  </span>
                </div>

                <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pe-1">
                  {loadingUsages ? (
                    <div className="space-y-2.5" role="status" aria-label={gt("Loading moments")}>
                      {[0, 1, 2].map((index) => (
                        <div
                          key={index}
                          className="space-y-2 rounded-xl border border-border/70 bg-card/40 p-3"
                        >
                          <Skeleton className="h-3.5 w-2/3" />
                          <Skeleton className="h-3 w-1/3" />
                          <Skeleton className="h-9 w-full" />
                        </div>
                      ))}
                    </div>
                  ) : activeUsagesError ? (
                    <div className="flex flex-col items-start gap-2 rounded-xl border border-border/70 bg-card/40 p-3.5 text-xs text-muted-foreground">
                      <p>{activeUsagesError}</p>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setReloadNonce((count) => count + 1)}
                      >
                        <T>Retry</T>
                      </Button>
                    </div>
                  ) : activeUsagesResult && activeUsagesResult.usages.length > 0 ? (
                    <>
                      {activeUsagesResult.usages.map((usage) => (
                        <UsageMomentCard
                          key={usage.occurrenceKey}
                          environmentId={environmentId}
                          usage={usage}
                          onJump={handleJump}
                        />
                      ))}
                      {activeLoadMoreError ? (
                        <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-xs text-muted-foreground">
                          <span className="min-w-0 truncate">{activeLoadMoreError}</span>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              if (activeLoadMoreCursorExpired) {
                                setUsagesCursorRecovery({ baseKey: baseUsagesKey, attempts: 0 });
                                setReloadNonce((count) => count + 1);
                              } else {
                                handleLoadMoreUsages();
                              }
                            }}
                          >
                            <T>Retry</T>
                          </Button>
                        </div>
                      ) : activeUsagesResult.nextCursor !== null ? (
                        <div className="pt-1">
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={loadingMoreUsages}
                            onClick={handleLoadMoreUsages}
                            className="w-full"
                          >
                            {loadingMoreUsages ? (
                              <T>Loading more…</T>
                            ) : (
                              <T>Load more occurrences</T>
                            )}
                          </Button>
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <div className="space-y-2 rounded-xl border border-border/70 bg-card/40 p-4 text-xs text-muted-foreground">
                      <p>
                        <T>No visible thread occurrences found.</T>
                      </p>
                      {hasNarrowingFilter && !useAllEnvironmentUses ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => setBroadenedGroupKey(item.groupKey)}
                        >
                          <T>All uses</T>
                        </Button>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </DialogPopup>
      </Dialog>

      {activeExpandedImage ? (
        <ExpandedImageDialog preview={activeExpandedImage} onClose={() => setExpandedImage(null)} />
      ) : null}
    </>
  );
}
