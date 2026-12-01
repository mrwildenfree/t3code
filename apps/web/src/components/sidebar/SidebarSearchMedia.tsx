import { useAtomValue } from "@effect/atom-react";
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
import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { useAssetUrlState } from "~/assets/assetUrls";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { orchestrationEnvironment } from "~/state/orchestration";
import { serverEnvironment } from "~/state/server";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { openAttachmentInspector, openMediaGallery } from "../chat/mediaGalleryStore";
import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { AttachmentImage } from "../media/AttachmentImage";
import { Popover, PopoverPopup } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";

const SIDEBAR_MEDIA_LIMIT = 6;
const SIDEBAR_MEDIA_SEARCH_DEBOUNCE_MS = 150;

export interface SidebarMediaScope {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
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

  if (input.scopedProjectRefs.length === 1) {
    const [singleRef] = input.scopedProjectRefs;
    if (!singleRef || !eligibleIds.has(singleRef.environmentId)) {
      return null;
    }
    return {
      environmentId: singleRef.environmentId,
      projectId: singleRef.projectId,
    };
  }

  if (input.scopedProjectRefs.length > 1) {
    const scopedEligibleIds = new Set(
      input.scopedProjectRefs
        .map((ref) => ref.environmentId)
        .filter((envId) => eligibleIds.has(envId)),
    );
    if (scopedEligibleIds.size === 0) return null;
    const environmentId =
      input.activeEnvironmentId && scopedEligibleIds.has(input.activeEnvironmentId)
        ? input.activeEnvironmentId
        : input.primaryEnvironmentId && scopedEligibleIds.has(input.primaryEnvironmentId)
          ? input.primaryEnvironmentId
          : (scopedEligibleIds.values().next().value ?? null);
    return environmentId ? { environmentId, projectId: null } : null;
  }

  const environmentId =
    input.activeEnvironmentId && eligibleIds.has(input.activeEnvironmentId)
      ? input.activeEnvironmentId
      : input.primaryEnvironmentId && eligibleIds.has(input.primaryEnvironmentId)
        ? input.primaryEnvironmentId
        : eligibleEnvironments[0]!.environmentId;

  return { environmentId, projectId: null };
}

interface SidebarMediaFetchState {
  readonly filterKey: string;
  readonly result: AttachmentLibraryListResult | null;
}

function useSidebarSearchAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly kind: AttachmentLibraryKind;
  readonly query: string;
  readonly enabled: boolean;
  readonly keepResultWhenKeyUnchanged?: boolean;
}) {
  const listAttachments = useAtomQueryRunner(orchestrationEnvironment.listAttachments, {
    reportFailure: false,
    refresh: true,
  });

  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(input.environmentId));
  const hiddenTags = useAtomValue(serverEnvironment.hiddenThreadTagsAtom(input.environmentId));
  const hiddenTagsReady = serverSettings !== null;
  const hiddenTagsKey = hiddenTags === null ? "" : hiddenTags.join("\u0001");

  const filterKey = `${input.environmentId}\0${input.projectId ?? ""}\0${input.kind}\0${hiddenTagsKey}\0${input.query}`;
  const [state, setState] = useState<SidebarMediaFetchState>({
    filterKey: "",
    result: null,
  });

  const activationIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const fetchAttachments = useEffectEvent(
    (requestFilterKey: string, activationId: number, controller: AbortController) => {
      const filters = attachmentLibraryFilters({
        ...(input.projectId !== null ? { projectId: input.projectId } : {}),
        kind: input.kind,
        includeArchived: true,
        ...(hiddenTags !== null ? { hiddenTags } : {}),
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

  const ariaLabel = gt(
    "{name} ({threads, plural, one {{threads} thread} other {{threads} threads}})",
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
  onDismiss,
}: {
  readonly mediaScope: SidebarMediaScope | null;
  readonly open: boolean;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly searchBoxRef: RefObject<HTMLElement | null>;
  readonly onDismiss: (reason?: "escape-key" | "action" | "dismiss") => void;
}) {
  const gt = useGT();
  const popupRef = useRef<HTMLDivElement>(null);

  if (!mediaScope) return null;

  return (
    <SidebarSearchMediaDropdownContent
      environmentId={mediaScope.environmentId}
      projectId={mediaScope.projectId}
      open={open}
      anchorRef={anchorRef}
      searchBoxRef={searchBoxRef}
      popupRef={popupRef}
      gt={gt}
      onDismiss={onDismiss}
    />
  );
}

function SidebarSearchMediaDropdownContent({
  environmentId,
  projectId,
  open,
  anchorRef,
  searchBoxRef,
  popupRef,
  gt,
  onDismiss,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly open: boolean;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly searchBoxRef: RefObject<HTMLElement | null>;
  readonly popupRef: RefObject<HTMLDivElement | null>;
  readonly gt: ReturnType<typeof useGT>;
  readonly onDismiss: (reason?: "escape-key" | "action" | "dismiss") => void;
}) {
  const { result, hiddenTags } = useSidebarSearchAttachments({
    environmentId,
    projectId,
    kind: "all",
    query: "",
    enabled: open,
    keepResultWhenKeyUnchanged: true,
  });

  const items = result?.items ?? [];
  const popoverOpen = open && items.length > 0;

  const handleSelectIndex = (selectedIndex: number) => {
    onDismiss("action");
    openAttachmentInspector({
      environmentId,
      items,
      selectedIndex,
      filters: {
        projectId,
        includeArchived: true,
        hiddenTags,
      },
    });
  };

  const handleViewAll = () => {
    onDismiss("action");
    openMediaGallery({
      environmentId,
      initialProjectId: projectId,
      initialKind: "all",
    });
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
        anchor={anchorRef}
        side="bottom"
        align="start"
        sideOffset={6}
        padding="none"
        initialFocus={false}
        finalFocus={false}
        aria-label={gt("Recent uploads")}
        data-sidebar-search-media-dropdown="true"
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
      projectId={mediaScope.projectId}
      query={trimmedQuery}
    />
  );
}

function SidebarSearchMediaResultsContent({
  environmentId,
  projectId,
  query,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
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
    projectId,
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
        projectId,
        includeArchived: true,
        hiddenTags,
      },
    });
  };

  const handleViewAll = () => {
    openMediaGallery({
      environmentId,
      initialProjectId: projectId,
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
