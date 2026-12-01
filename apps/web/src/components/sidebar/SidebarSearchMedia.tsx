import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  attachmentLibraryFilters,
  attachmentLibraryMediaKind,
} from "@t3tools/client-runtime/state/attachment-library";
import type {
  AttachmentLibraryGroupItem,
  AttachmentLibraryKind,
  AttachmentLibraryListResult,
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
} from "@t3tools/contracts";
import { fileIconPathForMimeType } from "@t3tools/shared/mediaPreview";
import { T, useGT } from "gt-react";
import { FilmIcon, ImageIcon, Volume2Icon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useAssetUrlState } from "~/assets/assetUrls";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { openAttachmentInspector, openMediaGallery } from "../chat/mediaGalleryStore";
import { useAttachmentLibraryVisibility } from "../chat/useAttachmentLibraryVisibility";
import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { AttachmentImage } from "../media/AttachmentImage";
import { Popover, PopoverPopup } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";

const SIDEBAR_MEDIA_LIMIT = 6;
const SIDEBAR_MEDIA_SEARCH_DEBOUNCE_MS = 150;

export interface SidebarMediaScope {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<ProjectId> | null;
}

export function resolveSidebarMediaScope(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly serverConfig: EnvironmentServerConfig | null;
  }>;
  readonly readableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly scopedProjectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly activeEnvironmentId: EnvironmentId | null;
}): SidebarMediaScope | null {
  const eligibleEnvironments = input.environments.filter(
    (env) =>
      env.serverConfig?.environment.capabilities.attachmentLibrary === true &&
      input.readableEnvironmentIds.has(env.environmentId),
  );
  if (eligibleEnvironments.length === 0) return null;

  const eligibleIds = new Set(eligibleEnvironments.map((env) => env.environmentId));

  if (input.scopedProjectRefs.length >= 1) {
    const scopedEnvIds = new Set(input.scopedProjectRefs.map((ref) => ref.environmentId));
    if (scopedEnvIds.size !== 1) return null;
    const environmentId = scopedEnvIds.values().next().value;
    if (!environmentId || !eligibleIds.has(environmentId)) {
      return null;
    }
    const projectIds = Array.from(
      new Set(input.scopedProjectRefs.map((ref) => ref.projectId)),
    ).toSorted() as ReadonlyArray<ProjectId>;
    return projectIds.length > 0 ? { environmentId, projectIds } : null;
  }

  const environmentId =
    input.activeEnvironmentId && eligibleIds.has(input.activeEnvironmentId)
      ? input.activeEnvironmentId
      : input.primaryEnvironmentId && eligibleIds.has(input.primaryEnvironmentId)
        ? input.primaryEnvironmentId
        : eligibleEnvironments[0]!.environmentId;

  return { environmentId, projectIds: null };
}

interface SidebarMediaFetchState {
  readonly filterKey: string;
  readonly result: AttachmentLibraryListResult | null;
}

function useSidebarSearchAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<ProjectId> | null;
  readonly kind: AttachmentLibraryKind;
  readonly query: string;
  readonly enabled: boolean;
  readonly keepResultWhenKeyUnchanged?: boolean;
}) {
  const listAttachments = useAtomQueryRunner(orchestrationEnvironment.listAttachments, {
    reportFailure: false,
    refresh: true,
  });

  const {
    ready: hiddenTagsReady,
    hiddenTags,
    anyEnvironmentHiding,
    excludeThreadIds,
    visibleDelegatedThreadIds,
    visibilityKey,
  } = useAttachmentLibraryVisibility(input.environmentId);

  const filterKey = `${input.environmentId}\0${input.projectIds?.join(",") ?? ""}\0${input.kind}\0${visibilityKey}\0${input.query}`;
  const [state, setState] = useState<SidebarMediaFetchState>({
    filterKey: "",
    result: null,
  });

  const activationIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const fetchAttachments = useEffectEvent(
    (requestFilterKey: string, activationId: number, controller: AbortController) => {
      const filters = attachmentLibraryFilters({
        ...(input.projectIds !== null
          ? input.projectIds.length === 1
            ? { projectId: input.projectIds[0]! }
            : { projectIds: input.projectIds }
          : {}),
        kind: input.kind,
        includeArchived: true,
        ...(hiddenTags !== null ? { hiddenTags } : {}),
        ...(anyEnvironmentHiding ? { anyEnvironmentHiding: true } : {}),
        ...(excludeThreadIds.length > 0 ? { excludeThreadIds } : {}),
        ...(visibleDelegatedThreadIds.length > 0 ? { visibleDelegatedThreadIds } : {}),
        query: input.query,
      });

      void listAttachments(
        {
          environmentId: input.environmentId,
          input: {
            ...filters,
            limit: SIDEBAR_MEDIA_LIMIT,
          },
        },
        { signal: controller.signal },
      ).then((result) => {
        if (controller.signal.aborted || activationIdRef.current !== activationId) return;
        if (result._tag === "Failure") {
          setState({ filterKey: requestFilterKey, result: null });
          return;
        }
        setState({ filterKey: requestFilterKey, result: result.value });
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches matching uploads for the sidebar search affordance with cancellation
  useEffect(() => {
    const activationId = activationIdRef.current + 1;
    activationIdRef.current = activationId;
    abortControllerRef.current?.abort();

    if (!input.enabled || !hiddenTagsReady) {
      abortControllerRef.current = null;
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    fetchAttachments(filterKey, activationId, controller);

    return () => {
      controller.abort();
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    };
  }, [filterKey, hiddenTagsReady, input.enabled]);

  const currentResult =
    input.enabled || input.keepResultWhenKeyUnchanged
      ? state.filterKey === filterKey
        ? state.result
        : null
      : null;

  return {
    result: currentResult,
    hiddenTags,
  };
}

function SidebarSearchMediaTile({
  environmentId,
  item,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: AttachmentLibraryGroupItem;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const [imageErrorSrc, setImageErrorSrc] = useState<string | null>(null);
  const assetState = useAssetUrlState(
    environmentId,
    item.fileAvailable && item.isImage
      ? {
          _tag: "attachment",
          attachmentId: item.attachmentId,
          fileName: item.name,
          mimeType: item.mimeType,
          disposition: "inline",
        }
      : null,
  );

  const previewSrc = assetState._tag === "Success" ? assetState.url : null;
  const imageFailed =
    assetState._tag === "Failure" || (previewSrc !== null && imageErrorSrc === previewSrc);
  const mediaKind = attachmentLibraryMediaKind(item);
  const isImage = mediaKind === "image";
  const isVideo = mediaKind === "video";
  const isAudio = mediaKind === "audio";

  const ariaLabel = item.fileAvailable
    ? gt("{name} ({threads, plural, one {{threads} thread} other {{threads} threads}})", {
        name: item.name,
        threads: item.threadCount,
      })
    : gt(
        "{name} ({threads, plural, one {{threads} thread} other {{threads} threads}}, unavailable)",
        {
          name: item.name,
          threads: item.threadCount,
        },
      );

  return (
    <SharedTooltipTrigger
      label={item.name}
      render={
        <button
          type="button"
          data-sidebar-search-media-tile="true"
          aria-label={ariaLabel}
          onClick={onSelect}
          className={cn(
            "group relative aspect-square w-full overflow-hidden rounded-md border border-border/60 bg-muted/40",
            "transition-[transform,border-color,background-color] duration-150 ease-out motion-reduce:transform-none",
            "hover:border-foreground/30 hover:bg-muted/60",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            "active:scale-[0.98]",
          )}
        />
      }
    >
      {isImage && item.fileAvailable && previewSrc && !imageFailed ? (
        <AttachmentImage
          src={previewSrc}
          name={item.name}
          mimeType={item.mimeType}
          alt=""
          decoding="async"
          loading="lazy"
          onError={() => setImageErrorSrc(previewSrc)}
          className="size-full object-cover transition-transform duration-150 ease-out group-hover:scale-[1.03] motion-reduce:transform-none"
        />
      ) : isImage && item.fileAvailable && !imageFailed ? (
        <Skeleton className="size-full" />
      ) : (
        <div
          className={cn(
            "flex size-full flex-col items-center justify-center gap-1 px-1",
            !item.fileAvailable && "opacity-60",
          )}
        >
          {isVideo ? (
            <FilmIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : isAudio ? (
            <Volume2Icon className="size-4 shrink-0 text-muted-foreground" />
          ) : isImage ? (
            <ImageIcon className="size-4 shrink-0 text-muted-foreground/70" />
          ) : (
            <PierreEntryIcon
              pathValue={fileIconPathForMimeType(item.name, item.mimeType)}
              kind="file"
              theme={resolvedTheme}
              className="size-4 shrink-0"
            />
          )}
          <span className="max-w-full truncate text-3xs leading-tight text-muted-foreground">
            {item.name}
          </span>
        </div>
      )}

      {item.usageCount > 1 ? (
        <span className="pointer-events-none absolute right-1 bottom-1 rounded bg-background/85 px-1 py-px text-3xs font-medium leading-tight tabular-nums text-foreground shadow-xs backdrop-blur-xs">
          {item.usageCount}×
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

export function SidebarSearchMediaDropdown({
  mediaScope,
  open,
  anchorRef,
  searchBoxRef,
  searchInputRef,
  onVisibleChange,
  onDismiss,
}: {
  readonly mediaScope: SidebarMediaScope | null;
  readonly open: boolean;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly searchBoxRef: RefObject<HTMLElement | null>;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onVisibleChange?: (visible: boolean) => void;
  readonly onDismiss: (reason?: "escape-key" | "action" | "dismiss") => void;
}) {
  const gt = useGT();
  const popupRef = useRef<HTMLDivElement>(null);

  if (!mediaScope) return null;

  return (
    <SidebarSearchMediaDropdownContent
      environmentId={mediaScope.environmentId}
      projectIds={mediaScope.projectIds}
      open={open}
      anchorRef={anchorRef}
      searchBoxRef={searchBoxRef}
      searchInputRef={searchInputRef}
      popupRef={popupRef}
      gt={gt}
      onVisibleChange={onVisibleChange}
      onDismiss={onDismiss}
    />
  );
}

function SidebarSearchMediaDropdownContent({
  environmentId,
  projectIds,
  open,
  anchorRef,
  searchBoxRef,
  searchInputRef,
  popupRef,
  gt,
  onVisibleChange,
  onDismiss,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<ProjectId> | null;
  readonly open: boolean;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly searchBoxRef: RefObject<HTMLElement | null>;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly popupRef: RefObject<HTMLDivElement | null>;
  readonly gt: ReturnType<typeof useGT>;
  readonly onVisibleChange?: ((visible: boolean) => void) | undefined;
  readonly onDismiss: (reason?: "escape-key" | "action" | "dismiss") => void;
}) {
  const { result, hiddenTags } = useSidebarSearchAttachments({
    environmentId,
    projectIds,
    kind: "all",
    query: "",
    enabled: open,
    keepResultWhenKeyUnchanged: true,
  });

  const items = result?.items ?? [];
  const popoverOpen = open && items.length > 0;
  const reportVisibleChange = useEffectEvent((visible: boolean) => {
    onVisibleChange?.(visible);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs computed media popover visibility to the sidebar search combobox aria-expanded attribute
  useEffect(() => {
    reportVisibleChange(popoverOpen);
    return () => reportVisibleChange(false);
  }, [popoverOpen]);

  const handleSelectIndex = (selectedIndex: number) => {
    onDismiss("action");
    openAttachmentInspector({
      environmentId,
      items,
      selectedIndex,
      filters: {
        projectId: projectIds?.length === 1 ? projectIds[0]! : null,
        projectIds,
        includeArchived: true,
        hiddenTags,
      },
    });
  };

  const handleViewAll = () => {
    onDismiss("action");
    openMediaGallery({
      environmentId,
      initialProjectIds: projectIds,
      initialScope: projectIds ? "project" : "all",
      initialKind: "all",
    });
  };

  const handlePopupKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onDismiss("escape-key");
      searchInputRef.current?.focus();
      return;
    }
    const container = popupRef.current;
    if (!container) return;
    const tiles = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[data-sidebar-search-media-tile="true"]',
      ),
    );
    const viewAllButton = container.querySelector<HTMLButtonElement>(
      'button[data-sidebar-search-media-view-all="true"]',
    );
    const active = document.activeElement;
    if (active === viewAllButton) {
      if (event.key === "ArrowDown" && tiles[0]) {
        event.preventDefault();
        tiles[0].focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        searchInputRef.current?.focus();
      } else if (event.key === "ArrowLeft" && tiles.length > 0) {
        event.preventDefault();
        tiles[tiles.length - 1]!.focus();
      }
      return;
    }
    const index = active instanceof HTMLButtonElement ? tiles.indexOf(active) : -1;
    if (index === -1) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      if (index + 1 < tiles.length) {
        tiles[index + 1]!.focus();
      } else {
        viewAllButton?.focus();
      }
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (index > 0) {
        tiles[index - 1]!.focus();
      } else {
        searchInputRef.current?.focus();
      }
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (index + 3 < tiles.length) {
        tiles[index + 3]!.focus();
      } else if (viewAllButton) {
        viewAllButton.focus();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (index >= 3) {
        tiles[index - 3]!.focus();
      } else {
        searchInputRef.current?.focus();
      }
    }
  };

  return (
    <Popover
      open={popoverOpen}
      modal={false}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) return;
        const target =
          details.reason === "focus-out"
            ? (details.event as FocusEvent).relatedTarget
            : details.reason === "outside-press"
              ? details.event.target
              : null;
        if (
          target instanceof Node &&
          (searchBoxRef.current?.contains(target) || popupRef.current?.contains(target))
        ) {
          details.cancel();
          return;
        }
        onDismiss(details.reason === "escape-key" ? "escape-key" : "dismiss");
      }}
    >
      <PopoverPopup
        ref={popupRef}
        id="sidebar-search-media-dropdown"
        anchor={anchorRef}
        side="bottom"
        align="start"
        sideOffset={6}
        padding="none"
        initialFocus={false}
        finalFocus={false}
        aria-label={gt("Recent uploads")}
        data-sidebar-search-media-dropdown="true"
        onKeyDown={handlePopupKeyDown}
        className="w-(--anchor-width) min-w-58 max-w-80 overflow-hidden"
      >
        <div className="flex flex-col gap-2 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-baseline gap-1.5">
              <span className="text-2xs font-medium text-muted-foreground">
                <T>Recent uploads</T>
              </span>
              <span className="text-3xs tabular-nums text-muted-foreground/75">
                {result?.totalCount ?? items.length}
              </span>
            </div>
            <button
              type="button"
              data-sidebar-search-media-view-all="true"
              onClick={handleViewAll}
              className="rounded px-1 -mr-1 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <T>View all</T>
            </button>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {items.map((item, index) => (
              <SidebarSearchMediaTile
                key={item.groupKey}
                environmentId={environmentId}
                item={item}
                onSelect={() => handleSelectIndex(index)}
              />
            ))}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function SidebarSearchMediaResults({
  mediaScope,
  query,
}: {
  readonly mediaScope: SidebarMediaScope | null;
  readonly query: string;
}) {
  const trimmedQuery = query.trim();
  if (!mediaScope || trimmedQuery.length === 0) return null;

  return (
    <SidebarSearchMediaResultsContent
      environmentId={mediaScope.environmentId}
      projectIds={mediaScope.projectIds}
      query={trimmedQuery}
    />
  );
}

function SidebarSearchMediaResultsContent({
  environmentId,
  projectIds,
  query,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<ProjectId> | null;
  readonly query: string;
}) {
  const gt = useGT();
  const [debouncedQuery, setDebouncedQuery] = useState(query);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces sidebar upload search input before issuing listAttachments RPC
  useEffect(() => {
    if (query === debouncedQuery) return;
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query);
    }, SIDEBAR_MEDIA_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [debouncedQuery, query]);

  const { result, hiddenTags } = useSidebarSearchAttachments({
    environmentId,
    projectIds,
    kind: "all",
    query: debouncedQuery,
    enabled: debouncedQuery.length > 0,
  });

  const items = result?.items ?? [];
  if (items.length === 0) return null;

  const handleSelectIndex = (selectedIndex: number) => {
    openAttachmentInspector({
      environmentId,
      items,
      selectedIndex,
      filters: {
        projectId: projectIds?.length === 1 ? projectIds[0]! : null,
        projectIds,
        includeArchived: true,
        hiddenTags,
      },
    });
  };

  const handleViewAll = () => {
    openMediaGallery({
      environmentId,
      initialProjectIds: projectIds,
      initialScope: projectIds ? "project" : "all",
      initialQuery: debouncedQuery,
      initialKind: "all",
    });
  };

  return (
    <section
      aria-label={gt("Matching uploads")}
      data-sidebar-search-media-results="true"
      className="mb-2 border-b border-sidebar-border/60 pb-2"
    >
      <div className="flex items-center justify-between gap-2 px-1 pb-1.5">
        <div className="flex items-baseline gap-1.5">
          <span className="text-2xs font-medium text-sidebar-muted-foreground">
            <T>Uploads</T>
          </span>
          <span className="text-3xs tabular-nums text-sidebar-muted-foreground/75">
            {result?.totalCount ?? items.length}
          </span>
        </div>
        <button
          type="button"
          onClick={handleViewAll}
          className="rounded px-1 -mr-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <T>View all</T>
        </button>
      </div>
      <div className="grid grid-cols-3 gap-1.5 px-1">
        {items.map((item, index) => (
          <SidebarSearchMediaTile
            key={item.groupKey}
            environmentId={environmentId}
            item={item}
            onSelect={() => handleSelectIndex(index)}
          />
        ))}
      </div>
    </section>
  );
}
