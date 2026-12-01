import type { LegendListRef } from "@legendapp/list/react";
import type { ChatAttachmentId } from "@t3tools/contracts";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { JumpTargetPhase } from "./threadMessageJumpProcedure";
import type { ThreadMessageJumpRequest } from "./threadMessageJumpStore";
import type { TimelineJumpHighlight } from "./timelineRowContext";

const JUMP_VIEW_MARGIN = 96;
const JUMP_SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

interface JumpNavigationState {
  requestId: string | null;
  dismissed: boolean;
  settled: boolean;
  scrolled: boolean;
  refinementFrame: number | null;
}

interface TargetDescriptor {
  readonly attachmentId: ChatAttachmentId | null;
  readonly slot: number | null;
  readonly questionId: string | null;
}

function targetDescriptorForRequest(request: ThreadMessageJumpRequest): TargetDescriptor {
  switch (request.target.kind) {
    case "message":
      return {
        attachmentId: request.target.attachmentId ?? null,
        slot: request.target.slot ?? null,
        questionId: null,
      };
    case "sent-message":
      return {
        attachmentId: request.target.attachmentId ?? null,
        slot: null,
        questionId: null,
      };
    case "tool-output":
      return { attachmentId: null, slot: null, questionId: null };
    case "question-answer":
      return {
        attachmentId: request.target.attachmentId,
        slot: null,
        questionId: request.target.questionId,
      };
  }
}

function findJumpTargetElement(
  viewport: HTMLElement,
  rowId: string,
  target: TargetDescriptor,
): { readonly element: HTMLElement; readonly matchedAttachment: boolean } | null {
  const rowEl = viewport.querySelector<HTMLElement>(
    `[data-timeline-row-id="${CSS.escape(rowId)}"]`,
  );
  if (!rowEl) return null;
  if (target.attachmentId !== null) {
    const idSelector = `[data-attachment-jump-id="${CSS.escape(target.attachmentId)}"]`;
    const scopedSelector =
      target.slot !== null
        ? `${idSelector}[data-attachment-jump-slot="${target.slot}"]`
        : target.questionId !== null
          ? `${idSelector}[data-attachment-jump-question-id="${CSS.escape(target.questionId)}"]`
          : null;
    const attachmentEl =
      (scopedSelector ? rowEl.querySelector<HTMLElement>(scopedSelector) : null) ??
      rowEl.querySelector<HTMLElement>(idSelector);
    if (attachmentEl) return { element: attachmentEl, matchedAttachment: true };
  }
  return { element: rowEl, matchedAttachment: false };
}

export function useThreadMessageJump({
  threadKey,
  request,
  highlightedThreadKey,
  phase,
  viewport,
  listRef,
  rowIndex,
  contentInsetEndAdjustment,
  onManualNavigation,
  onSettled,
  onDismiss,
}: {
  readonly threadKey: string;
  readonly request: ThreadMessageJumpRequest | null;
  readonly highlightedThreadKey: string | null;
  readonly phase: JumpTargetPhase | null;
  readonly viewport: HTMLElement | null;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly rowIndex: number;
  readonly contentInsetEndAdjustment: number;
  readonly onManualNavigation: () => void;
  readonly onSettled: (requestId: string) => void;
  readonly onDismiss: (requestId?: string) => void;
}) {
  const [listLoaded, setListLoaded] = useState(false);
  const [settledRequestId, setSettledRequestId] = useState<string | null>(null);
  const [dismissedRequestId, setDismissedRequestId] = useState<string | null>(null);
  const [settledHighlightState, setSettledHighlightState] = useState<{
    readonly threadKey: string;
    readonly highlight: TimelineJumpHighlight;
  } | null>(null);
  const navRef = useRef<JumpNavigationState>({
    requestId: null,
    dismissed: false,
    settled: false,
    scrolled: false,
    refinementFrame: null,
  });

  const currentRequestId = request?.requestId ?? null;
  if (currentRequestId === null && (settledRequestId !== null || dismissedRequestId !== null)) {
    setSettledRequestId(null);
    setDismissedRequestId(null);
  } else if (
    currentRequestId !== null &&
    settledRequestId !== null &&
    settledRequestId !== currentRequestId
  ) {
    setSettledRequestId(null);
  }
  if (
    settledHighlightState !== null &&
    (settledHighlightState.threadKey !== threadKey ||
      highlightedThreadKey !== threadKey ||
      (currentRequestId !== null && settledHighlightState.highlight.requestId !== currentRequestId))
  ) {
    setSettledHighlightState(null);
  }

  const releaseFollow = useEffectEvent(() => onManualNavigation());
  const settleRequest = useEffectEvent((requestId: string) => onSettled(requestId));
  const dismissRequest = useEffectEvent((requestId?: string) => onDismiss(requestId));

  const ensureNavForRequest = useEffectEvent((requestId: string): JumpNavigationState => {
    const nav = navRef.current;
    if (nav.requestId !== requestId) {
      if (nav.refinementFrame !== null) {
        cancelAnimationFrame(nav.refinementFrame);
      }
      navRef.current = {
        requestId,
        dismissed: false,
        settled: false,
        scrolled: false,
        refinementFrame: null,
      };
      releaseFollow();
    }
    return navRef.current;
  });

  // Attach Escape / manual-navigation cancellation listeners for the active jump request.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases timeline live follow and attaches Escape/scroll cancellation for the active jump request
  useEffect(() => {
    if (!request) {
      if (navRef.current.refinementFrame !== null) {
        cancelAnimationFrame(navRef.current.refinementFrame);
      }
      navRef.current = {
        requestId: null,
        dismissed: false,
        settled: false,
        scrolled: false,
        refinementFrame: null,
      };
      return;
    }

    const requestId = request.requestId;
    ensureNavForRequest(requestId);

    const cancelIfPending = () => {
      const nav = navRef.current;
      if (nav.requestId !== requestId || nav.dismissed || nav.settled) return;
      nav.dismissed = true;
      if (nav.refinementFrame !== null) {
        cancelAnimationFrame(nav.refinementFrame);
        nav.refinementFrame = null;
      }
      listRef.current?.cancelScroll();
      setDismissedRequestId(requestId);
      dismissRequest(requestId);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (
        JUMP_SCROLL_KEYS.has(event.key) &&
        event.target instanceof Node &&
        viewport?.contains(event.target)
      ) {
        cancelIfPending();
      }
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY !== 0) cancelIfPending();
    };
    const onPointerOrTouch = () => cancelIfPending();

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerOrTouch, true);
    viewport?.addEventListener("wheel", onWheel, { passive: true });
    viewport?.addEventListener("touchmove", onPointerOrTouch, { passive: true });

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerOrTouch, true);
      viewport?.removeEventListener("wheel", onWheel);
      viewport?.removeEventListener("touchmove", onPointerOrTouch);
    };
  }, [request, viewport, listRef]);

  // Clear jump request automatically if history resolution failed so timeline controls unlock.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retires failed jump requests once the failure toast has been emitted
  useEffect(() => {
    if (request && phase?._tag === "failed") {
      dismissRequest(request.requestId);
    }
  }, [request, phase]);

  // Scroll the virtual list to the ready row, then refine once to frame the exact attachment node.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives imperative LegendList scrollToIndex and viewport offset refinement once target row mounts
  useLayoutEffect(() => {
    if (!request || !phase || phase._tag !== "ready" || !listLoaded || rowIndex < 0) return;
    const list = listRef.current;
    if (!list || !viewport) return;
    // Initialize nav state here too because useLayoutEffect runs before useEffect on first render.
    const nav = ensureNavForRequest(request.requestId);
    if (nav.dismissed || nav.scrolled) return;

    nav.scrolled = true;
    // A cold thread has no list when the request arrives, so the release in
    // ensureNavForRequest found no viewport. Release again now that one exists, or the
    // follow that settling re-enables scrolls the list back to its end.
    releaseFollow();
    const requestId = request.requestId;
    const rowId = phase.rowId;
    const entryId = phase.entryId;
    const targetDescriptor = targetDescriptorForRequest(request);

    const finalizeSettled = (matchedAttachment: boolean) => {
      navRef.current.settled = true;
      setSettledHighlightState({
        threadKey,
        highlight: {
          requestId,
          rowId,
          entryId,
          attachmentId: targetDescriptor.attachmentId,
          slot: targetDescriptor.slot,
          questionId: targetDescriptor.questionId,
          rowFallback: !matchedAttachment,
        },
      });
      setSettledRequestId(requestId);
      settleRequest(requestId);
    };

    const refineAlignment = (remainingAttempts: number) => {
      if (navRef.current.requestId !== requestId || navRef.current.dismissed) return;
      const currentList = listRef.current;
      if (!currentList || !viewport.isConnected) return;
      const targetMatch = findJumpTargetElement(viewport, rowId, targetDescriptor);
      if (!targetMatch) {
        if (remainingAttempts > 0) {
          navRef.current.refinementFrame = requestAnimationFrame(() =>
            refineAlignment(remainingAttempts - 1),
          );
          return;
        }
        finalizeSettled(false);
        return;
      }

      const { element: targetEl, matchedAttachment } = targetMatch;
      const rect = targetEl.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (rect.height > 0 && viewportRect.height > 0) {
        const margin = Math.min(
          JUMP_VIEW_MARGIN,
          Math.max(16, (viewportRect.height - contentInsetEndAdjustment - rect.height) / 2),
        );
        const top = viewportRect.top + margin;
        const bottom = viewportRect.bottom - margin - contentInsetEndAdjustment;
        const delta =
          rect.top < top ? rect.top - top : rect.bottom > bottom ? rect.bottom - bottom : 0;
        const scroll = currentList.getState?.().scroll;
        if (Math.abs(delta) >= 1 && typeof scroll === "number") {
          currentList.scrollToOffset({ offset: Math.max(0, scroll + delta), animated: false });
          if (remainingAttempts > 0) {
            navRef.current.refinementFrame = requestAnimationFrame(() =>
              refineAlignment(remainingAttempts - 1),
            );
            return;
          }
        }
      }
      finalizeSettled(matchedAttachment);
    };

    void list
      .scrollToIndex({
        index: rowIndex,
        animated: false,
        viewOffset: JUMP_VIEW_MARGIN,
      })
      .then(() => {
        if (navRef.current.requestId !== requestId || navRef.current.dismissed) return;
        navRef.current.refinementFrame = requestAnimationFrame(() => refineAlignment(1));
      });
  }, [
    threadKey,
    request,
    phase,
    listLoaded,
    rowIndex,
    viewport,
    listRef,
    contentInsetEndAdjustment,
  ]);

  const positioning =
    request !== null &&
    phase?._tag !== "failed" &&
    settledRequestId !== request.requestId &&
    dismissedRequestId !== request.requestId;

  const targetDescriptor = request ? targetDescriptorForRequest(request) : null;
  const activeHighlight: TimelineJumpHighlight | null =
    request !== null &&
    phase?._tag === "ready" &&
    dismissedRequestId !== request.requestId &&
    targetDescriptor !== null
      ? {
          requestId: request.requestId,
          rowId: phase.rowId,
          entryId: phase.entryId,
          attachmentId: targetDescriptor.attachmentId,
          slot: targetDescriptor.slot,
          questionId: targetDescriptor.questionId,
          rowFallback: targetDescriptor.attachmentId === null,
        }
      : null;
  const persistedHighlight =
    settledHighlightState !== null &&
    settledHighlightState.threadKey === threadKey &&
    highlightedThreadKey === threadKey
      ? settledHighlightState.highlight
      : null;

  return {
    positioning,
    onListLoad: () => setListLoaded(true),
    alwaysRender:
      positioning && phase?._tag === "ready" ? ({ keys: [phase.rowId] } as const) : undefined,
    highlight: persistedHighlight ?? activeHighlight,
  };
}
