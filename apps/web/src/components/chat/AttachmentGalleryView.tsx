import { useAtomValue } from "@effect/atom-react";
import {
  applyAttachmentLibraryPage,
  attachmentLibraryFilters,
} from "@t3tools/client-runtime/state/attachment-library";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  AttachmentLibraryKind,
  AttachmentLibraryListResult,
  AttachmentLibrarySource,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ImageIcon, RotateCcwIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { serverEnvironment } from "../../state/server";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Skeleton } from "../ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { AttachmentGalleryCard } from "./AttachmentGalleryCard";
import { openAttachmentInspector } from "./mediaGalleryStore";
import { useAttachmentLibraryVisibility } from "./useAttachmentLibraryVisibility";

interface PageState {
  readonly filterKey: string;
  readonly result: AttachmentLibraryListResult | null;
  readonly loadingMore: boolean;
  readonly error: string | null;
}

const DEFAULT_INLINE_LIMIT = 18;
const DEFAULT_MODAL_LIMIT = 30;
const SEARCH_DEBOUNCE_MS = 200;

export interface AttachmentGalleryViewHeaderState {
  readonly source: AttachmentLibrarySource;
  readonly scope: "all" | "project";
  readonly kind: AttachmentLibraryKind;
  readonly query: string;
}

export function AttachmentGalleryView({
  environmentId,
  projectId = null,
  projectIds = null,
  initialScope = null,
  initialQuery = "",
  initialKind = "all",
  initialSource = "uploads",
  variant,
  scrollRoot = null,
  pageSize,
  headerActions,
  onFilterStateChange,
  onHasAnyUploadsChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null;
  readonly projectIds?: ReadonlyArray<ProjectId> | null;
  readonly initialScope?: "all" | "project" | null;
  readonly initialQuery?: string;
  readonly initialKind?: AttachmentLibraryKind;
  readonly initialSource?: AttachmentLibrarySource;
  readonly variant: "inline" | "modal";
  readonly scrollRoot?: HTMLElement | null;
  readonly pageSize?: number;
  readonly headerActions?: ReactNode;
  readonly onFilterStateChange?: (state: AttachmentGalleryViewHeaderState) => void;
  readonly onHasAnyUploadsChange?: (hasAny: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const listAttachments = useAtomQueryRunner(orchestrationEnvironment.listAttachments, {
    reportFailure: false,
    refresh: true,
  });

  const scopedProjectIds: ReadonlyArray<ProjectId> | null =
    projectIds && projectIds.length > 0
      ? (Array.from(new Set(projectIds)).toSorted() as ReadonlyArray<ProjectId>)
      : projectId !== null
        ? [projectId]
        : null;
  const scopedProjectIdsKey = scopedProjectIds?.join(",") ?? "";

  const limit = pageSize ?? (variant === "inline" ? DEFAULT_INLINE_LIMIT : DEFAULT_MODAL_LIMIT);
  const [queryInput, setQueryInput] = useState(initialQuery);
  const [debouncedQuery, setDebouncedQuery] = useState(() => initialQuery.trim());
  const supportsAgentOutputs =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .attachmentLibraryAgentOutputs === true;
  const [selectedSource, setSource] = useState(initialSource);
  const source = supportsAgentOutputs ? selectedSource : "uploads";
  const isAgent = source === "agent";
  const [kind, setKind] = useState<AttachmentLibraryKind>(initialKind);
  const [scope, setScope] = useState<"all" | "project">(() =>
    scopedProjectIds !== null ? (initialScope ?? (variant === "modal" ? "project" : "all")) : "all",
  );
  const [includeArchived, setIncludeArchived] = useState(true);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Sync default project scope when clearing project context.
  const [prevProjectContext, setPrevProjectContext] = useState<{
    readonly variant: "inline" | "modal";
    readonly scopedProjectIdsKey: string;
  }>({ variant, scopedProjectIdsKey });
  if (
    prevProjectContext.variant !== variant ||
    prevProjectContext.scopedProjectIdsKey !== scopedProjectIdsKey
  ) {
    setPrevProjectContext({ variant, scopedProjectIdsKey });
    if (scopedProjectIds === null && scope === "project") {
      setScope("all");
    }
  }

  // Debounce search text to avoid querying SQLite on every keystroke.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces attachment gallery search input before firing listAttachments RPC
  useEffect(() => {
    const trimmed = queryInput.trim();
    if (trimmed === debouncedQuery) return;
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [queryInput, debouncedQuery]);

  const {
    ready: hiddenTagsReady,
    hiddenTags,
    anyEnvironmentHiding,
    excludeThreadIds,
    visibleDelegatedThreadIds,
    visibilityKey,
  } = useAttachmentLibraryVisibility(environmentId);

  const effectiveProjectIds = scope === "project" ? scopedProjectIds : null;
  const effectiveProjectId =
    effectiveProjectIds && effectiveProjectIds.length === 1 ? effectiveProjectIds[0]! : undefined;
  const isUnfiltered =
    effectiveProjectIds === null && kind === "all" && includeArchived && debouncedQuery === "";
  const baseFilterKey = `${environmentId}\0${source}\0${effectiveProjectIds?.join(",") ?? ""}\0${kind}\0${includeArchived ? "1" : "0"}\0${visibilityKey}\0${debouncedQuery}`;
  const [cursorRecovery, setCursorRecovery] = useState<{
    readonly baseFilterKey: string;
    readonly attempts: number;
  }>({ baseFilterKey: "", attempts: 0 });
  const recoveryAttempts =
    cursorRecovery.baseFilterKey === baseFilterKey ? cursorRecovery.attempts : 0;
  const filterKey = `${baseFilterKey}\0${hiddenTagsReady ? "1" : "0"}\0${reloadNonce}`;

  const [pageState, setPageState] = useState<PageState>({
    filterKey: "",
    result: null,
    loadingMore: false,
    error: null,
  });
  const activationIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const reportHasUploads = useEffectEvent((hasAny: boolean) => {
    onHasAnyUploadsChange?.(hasAny);
  });

  const activeFiltersPayload = () =>
    attachmentLibraryFilters({
      source,
      ...(effectiveProjectIds !== null
        ? effectiveProjectIds.length === 1
          ? { projectId: effectiveProjectIds[0]! }
          : { projectIds: effectiveProjectIds }
        : {}),
      kind,
      includeArchived,
      ...(hiddenTags !== null ? { hiddenTags } : {}),
      ...(anyEnvironmentHiding ? { anyEnvironmentHiding: true } : {}),
      ...(excludeThreadIds.length > 0 ? { excludeThreadIds } : {}),
      ...(visibleDelegatedThreadIds.length > 0 ? { visibleDelegatedThreadIds } : {}),
      query: debouncedQuery,
    });

  const loadInitialPage = useEffectEvent(
    (requestFilterKey: string, activationId: number, controller: AbortController) => {
      const filters = activeFiltersPayload();

      void listAttachments(
        {
          environmentId,
          input: {
            ...filters,
            limit,
          },
        },
        { signal: controller.signal },
      ).then((result) => {
        if (controller.signal.aborted || activationIdRef.current !== activationId) return;
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setPageState({
            filterKey: requestFilterKey,
            result: null,
            loadingMore: false,
            error:
              thrownErrorMessage(failure, m) ??
              (isAgent ? gt("Could not load agent outputs.") : gt("Could not load uploads.")),
          });
          return;
        }
        if (isUnfiltered && onHasAnyUploadsChange !== undefined) {
          if (result.value.totalCount > 0) {
            reportHasUploads(true);
          } else if (!isAgent) {
            if (supportsAgentOutputs) {
              void listAttachments(
                { environmentId, input: { ...filters, source: "agent", limit: 1 } },
                { signal: controller.signal },
              ).then((agentResult) => {
                if (controller.signal.aborted || activationIdRef.current !== activationId) return;
                reportHasUploads(
                  agentResult._tag === "Failure" || agentResult.value.totalCount > 0,
                );
              });
            } else {
              reportHasUploads(false);
            }
          }
        }
        setPageState({
          filterKey: requestFilterKey,
          result: result.value,
          loadingMore: false,
          error: null,
        });
      });
    },
  );

  // Load page 1 whenever environment, filters, hidden-tag readiness, or reload nonce change.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches initial page of attachment library items for the active filter set with cancellation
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
    loadInitialPage(filterKey, activationId, controller);
    return () => {
      controller.abort();
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    };
  }, [filterKey, hiddenTagsReady]);

  const loadingInitial = !hiddenTagsReady || pageState.filterKey !== filterKey;
  const currentResult = pageState.filterKey === filterKey ? pageState.result : null;
  const currentError = pageState.filterKey === filterKey ? pageState.error : null;
  const loadingMore = pageState.filterKey === filterKey && pageState.loadingMore;

  const requestNextPage = () => {
    if (loadingInitial || loadingMore || currentError !== null || !hiddenTagsReady) {
      return;
    }
    const nextCursor = currentResult?.nextCursor ?? null;
    if (nextCursor === null || currentResult === null) return;

    const activationId = activationIdRef.current;
    const controller = abortControllerRef.current;
    const requestBaseFilterKey = baseFilterKey;
    const requestFilterKey = filterKey;
    const expectedRevision = currentResult.revision;
    const filters = activeFiltersPayload();

    setPageState((current) =>
      current.filterKey === requestFilterKey && current.result?.nextCursor === nextCursor
        ? { ...current, loadingMore: true, error: null }
        : current,
    );

    void listAttachments(
      {
        environmentId,
        input: {
          ...filters,
          limit,
          cursor: nextCursor,
        },
      },
      controller ? { signal: controller.signal } : undefined,
    ).then((result) => {
      if (controller?.signal.aborted || activationIdRef.current !== activationId) {
        return;
      }
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        const tag =
          typeof failure === "object" && failure !== null && "_tag" in failure
            ? failure._tag
            : null;
        if (tag === "AttachmentLibraryCursorExpiredError") {
          if (recoveryAttempts < 1) {
            setCursorRecovery({
              baseFilterKey: requestBaseFilterKey,
              attempts: recoveryAttempts + 1,
            });
            setReloadNonce((count) => count + 1);
            return;
          }
          setPageState((current) =>
            current.filterKey === requestFilterKey && current.result?.nextCursor === nextCursor
              ? {
                  ...current,
                  loadingMore: false,
                  error:
                    thrownErrorMessage(failure, m) ??
                    (isAgent
                      ? gt("Could not load agent outputs.")
                      : gt("The upload list changed. Retry to refresh.")),
                }
              : current,
          );
          return;
        }
        setPageState((current) =>
          current.filterKey === requestFilterKey && current.result?.nextCursor === nextCursor
            ? {
                ...current,
                loadingMore: false,
                error:
                  thrownErrorMessage(failure, m) ??
                  (isAgent
                    ? gt("Could not load agent outputs.")
                    : gt("Could not load more uploads.")),
              }
            : current,
        );
        return;
      }

      if (result.value.revision !== expectedRevision) {
        if (recoveryAttempts < 1) {
          setCursorRecovery({
            baseFilterKey: requestBaseFilterKey,
            attempts: recoveryAttempts + 1,
          });
          setReloadNonce((count) => count + 1);
          return;
        }
        setPageState((current) =>
          current.filterKey === requestFilterKey && current.result?.nextCursor === nextCursor
            ? {
                ...current,
                loadingMore: false,
                error: isAgent
                  ? gt("Could not load agent outputs.")
                  : gt("The upload list changed. Retry to refresh."),
              }
            : current,
        );
        return;
      }

      setPageState((current) => {
        if (current.filterKey !== requestFilterKey || current.result?.nextCursor !== nextCursor) {
          return current;
        }
        const merged = applyAttachmentLibraryPage(current.result, nextCursor, result.value);
        if (merged === null) {
          return current;
        }
        return {
          ...current,
          result: merged,
          loadingMore: false,
          error: null,
        };
      });
    });
  };
  const observeNextPage = useEffectEvent(() => {
    requestNextPage();
  });

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const items = currentResult?.items ?? [];
  const totalCount = currentResult?.totalCount ?? 0;
  const hasMore = (currentResult?.nextCursor ?? null) !== null;

  // Lazy-load additional upload pages as the sentinel nears the viewport bottom.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes bottom scroll sentinel to trigger next cursor page automatically
  useEffect(() => {
    if (!hasMore || loadingInitial || loadingMore || currentError !== null) {
      return;
    }
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observeNextPage();
        }
      },
      {
        root: scrollRoot ?? null,
        rootMargin: "300px",
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loadingInitial, loadingMore, currentError, scrollRoot]);

  const hasActiveFilters =
    kind !== "all" || effectiveProjectIds !== null || debouncedQuery !== "" || !includeArchived;

  const resetFilters = () => {
    setQueryInput("");
    setDebouncedQuery("");
    setKind("all");
    setScope("all");
    setIncludeArchived(true);
    onFilterStateChange?.({ source, scope: "all", kind: "all", query: "" });
  };

  return (
    <div data-attachment-gallery={variant} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {variant === "inline" ? (
            <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
              {isAgent ? <T>Agent outputs</T> : <T>Recent uploads</T>}
            </h2>
          ) : null}
          {supportsAgentOutputs ? (
            <ToggleGroup
              aria-label={gt("Media source")}
              value={[source]}
              onValueChange={([selected]) => {
                if ((selected !== "uploads" && selected !== "agent") || selected === source) return;
                setSource(selected);
                if (variant === "modal") scrollRoot?.scrollTo({ top: 0 });
                onFilterStateChange?.({ source: selected, scope, kind, query: queryInput.trim() });
              }}
            >
              <ToggleGroupItem value="uploads">
                <T>Uploads</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="agent">
                <T>Agent outputs</T>
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}
          {totalCount > 0 ? (
            <span className="text-xs text-muted-foreground tabular-nums">
              {isAgent
                ? gt("{count, plural, one {{count} output} other {{count} outputs}}", {
                    count: totalCount,
                  })
                : gt("{count, plural, one {{count} upload} other {{count} uploads}}", {
                    count: totalCount,
                  })}
            </span>
          ) : null}
        </div>
        {headerActions ? <div className="flex items-center gap-1.5">{headerActions}</div> : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-44 flex-1 sm:max-w-72">
          <InputGroup>
            <InputGroupAddon align="inline-start">
              <SearchIcon aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              size="compact"
              value={queryInput}
              onChange={(event) => {
                const nextQuery = event.target.value;
                setQueryInput(nextQuery);
                onFilterStateChange?.({ source, scope, kind, query: nextQuery.trim() });
              }}
              placeholder={
                isAgent
                  ? gt("Search outputs, tools, threads…")
                  : gt("Search uploads, prompts, threads…")
              }
              aria-label={isAgent ? gt("Search agent outputs") : gt("Search uploads")}
            />
            {queryInput !== "" ? (
              <InputGroupAddon align="inline-end">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Clear search")}
                  onClick={() => {
                    setQueryInput("");
                    setDebouncedQuery("");
                    onFilterStateChange?.({ source, scope, kind, query: "" });
                  }}
                >
                  <XIcon />
                </Button>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
        </div>

        <ToggleGroup
          value={[kind]}
          onValueChange={(values) => {
            const selected = values.find(
              (entry): entry is AttachmentLibraryKind =>
                entry === "all" ||
                entry === "images" ||
                entry === "video" ||
                entry === "audio" ||
                entry === "files",
            );
            if (selected) {
              setKind(selected);
              onFilterStateChange?.({ source, scope, kind: selected, query: queryInput.trim() });
            }
          }}
          aria-label={isAgent ? gt("Filter output type") : gt("Filter upload type")}
        >
          <ToggleGroupItem value="all">
            <T>All</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="images">
            <T>Images</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="video">
            <T>Video</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="audio">
            <T>Audio</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="files">
            <T>Files</T>
          </ToggleGroupItem>
        </ToggleGroup>

        {scopedProjectIds !== null ? (
          <ToggleGroup
            value={[scope]}
            onValueChange={(values) => {
              const selected = values.find(
                (entry): entry is "all" | "project" => entry === "all" || entry === "project",
              );
              if (selected) {
                setScope(selected);
                onFilterStateChange?.({ source, scope: selected, kind, query: queryInput.trim() });
              }
            }}
            aria-label={gt("Filter project scope")}
          >
            <ToggleGroupItem value="project">
              {scopedProjectIds.length > 1 ? <T>Selected projects</T> : <T>This project</T>}
            </ToggleGroupItem>
            <ToggleGroupItem value="all">
              <T>All projects</T>
            </ToggleGroupItem>
          </ToggleGroup>
        ) : null}

        {variant === "modal" ? (
          <Button
            size="xs"
            variant={includeArchived ? "secondary" : "outline"}
            aria-pressed={includeArchived}
            onClick={() => setIncludeArchived((current) => !current)}
          >
            <T>Include archived</T>
          </Button>
        ) : null}
      </div>

      {loadingInitial && items.length === 0 ? (
        <div
          role="status"
          aria-label={isAgent ? gt("Loading agent outputs") : gt("Loading uploads")}
          className={cn(
            "grid gap-3",
            variant === "inline"
              ? "grid-cols-2 sm:grid-cols-3 md:grid-cols-4"
              : "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5",
          )}
        >
          {Array.from({ length: variant === "inline" ? 8 : 10 }, (_, index) => (
            <div
              key={index}
              className="overflow-hidden rounded-xl border border-border/70 bg-card/40"
            >
              <Skeleton className="aspect-[4/3] w-full" />
              <div className="space-y-1.5 px-2.5 py-2">
                <Skeleton className="h-3 w-3/4" />
                <Skeleton className="h-2.5 w-1/2" />
              </div>
            </div>
          ))}
        </div>
      ) : currentError && items.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-border/70 bg-card/40 px-4 py-8 text-center">
          <p className="text-sm text-muted-foreground">{currentError}</p>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setCursorRecovery({ baseFilterKey, attempts: 0 });
              setReloadNonce((count) => count + 1);
            }}
          >
            <RotateCcwIcon aria-hidden="true" />
            <span>
              <T>Retry</T>
            </span>
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-card/25 px-4 py-8 text-center">
          <ImageIcon className="size-6 text-muted-foreground/70" aria-hidden="true" />
          <p className="text-sm font-medium text-foreground">
            {isAgent ? (
              hasActiveFilters ? (
                gt("No matching agent outputs")
              ) : (
                gt("No agent outputs yet")
              )
            ) : hasActiveFilters ? (
              <T>No matching uploads</T>
            ) : (
              <T>No uploads recorded yet</T>
            )}
          </p>
          <p className="max-w-md text-xs text-muted-foreground">
            {hasActiveFilters ? (
              <T>Try clearing filters or searching across all projects.</T>
            ) : isAgent ? (
              <T>Images, recordings, and other media produced by agents appear here.</T>
            ) : (
              <T>
                Images, files, videos, and audio shared in prompts appear here for quick recall.
              </T>
            )}
          </p>
          {hasActiveFilters ? (
            <Button size="xs" variant="outline" onClick={resetFilters}>
              <T>Reset filters</T>
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          <div
            className={cn(
              "grid gap-3",
              variant === "inline"
                ? "grid-cols-2 sm:grid-cols-3 md:grid-cols-4"
                : "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5",
            )}
          >
            {items.map((item, index) => (
              <AttachmentGalleryCard
                key={item.groupKey}
                environmentId={environmentId}
                item={item}
                onSelect={() =>
                  openAttachmentInspector({
                    environmentId,
                    items,
                    selectedIndex: index,
                    filters: {
                      source,
                      projectId: effectiveProjectId ?? null,
                      projectIds: effectiveProjectIds,
                      includeArchived,
                      hiddenTags,
                    },
                  })
                }
              />
            ))}
          </div>

          <div ref={sentinelRef} aria-hidden="true" className="h-px w-full" />

          {hasMore || currentError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="text-2xs text-muted-foreground tabular-nums">
                {gt("Showing {shown} of {total}", {
                  shown: items.length,
                  total: totalCount,
                })}
              </span>
              {currentError ? (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">{currentError}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setCursorRecovery({ baseFilterKey, attempts: 0 });
                      setReloadNonce((count) => count + 1);
                    }}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={loadingMore}
                  onClick={() => requestNextPage()}
                >
                  {loadingMore ? <T>Loading more…</T> : <T>Load more</T>}
                </Button>
              )}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
