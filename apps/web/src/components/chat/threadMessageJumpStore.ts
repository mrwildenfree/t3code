import {
  type AttachmentLibraryMomentTarget,
  type EnvironmentId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";

export interface ThreadMessageJumpRequest {
  readonly requestId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly target: AttachmentLibraryMomentTarget;
  readonly archivedThread?: boolean;
}

interface ThreadMessageJumpState {
  readonly request: ThreadMessageJumpRequest | null;
  readonly highlightedThreadKey: string | null;
  readonly highlightedToolItemId: TurnItemId | null;
  readonly archivedViewingThreadKey: string | null;
}

const INITIAL_THREAD_MESSAGE_JUMP_STATE: ThreadMessageJumpState = {
  request: null,
  highlightedThreadKey: null,
  highlightedToolItemId: null,
  archivedViewingThreadKey: null,
};

let jumpRequestCounter = 0;

export const useThreadMessageJumpStore = create<ThreadMessageJumpState>(
  () => INITIAL_THREAD_MESSAGE_JUMP_STATE,
);

export function requestThreadMessageJump(
  input: Omit<ThreadMessageJumpRequest, "requestId">,
): string {
  jumpRequestCounter += 1;
  const requestId = `jump-${jumpRequestCounter}`;
  const threadKey = scopedThreadKey({
    environmentId: input.environmentId,
    threadId: input.threadId,
  });
  useThreadMessageJumpStore.setState({
    request: { ...input, requestId },
    highlightedThreadKey: threadKey,
    highlightedToolItemId: input.target.kind === "tool-output" ? input.target.turnItemId : null,
    archivedViewingThreadKey: input.archivedThread ? threadKey : null,
  });
  return requestId;
}

export function clearThreadMessageJump(requestId?: string): void {
  useThreadMessageJumpStore.setState((current) => {
    if (current.request === null) return current;
    if (requestId !== undefined && current.request.requestId !== requestId) {
      return current;
    }
    return {
      ...current,
      request: null,
    };
  });
}

export function dismissThreadMessageJump(requestId?: string): void {
  useThreadMessageJumpStore.setState((current) => {
    if (
      requestId !== undefined &&
      current.request !== null &&
      current.request.requestId !== requestId
    ) {
      return current;
    }
    if (current.request === null && current.highlightedThreadKey === null) {
      return current;
    }
    return {
      ...current,
      request: null,
      highlightedThreadKey: null,
      highlightedToolItemId: null,
    };
  });
}

export function clearThreadMessageJumpForRoute(threadKey: string | null): void {
  useThreadMessageJumpStore.setState((current) => {
    const clearArchived =
      current.archivedViewingThreadKey !== null && current.archivedViewingThreadKey !== threadKey;
    const clearHighlight =
      current.highlightedThreadKey !== null && current.highlightedThreadKey !== threadKey;
    const requestThreadKey =
      current.request === null
        ? null
        : scopedThreadKey({
            environmentId: current.request.environmentId,
            threadId: current.request.threadId,
          });
    const clearRequest = current.request !== null && requestThreadKey !== threadKey;
    if (!clearArchived && !clearHighlight && !clearRequest) {
      return current;
    }
    return {
      request: clearRequest ? null : current.request,
      highlightedThreadKey: clearHighlight ? null : current.highlightedThreadKey,
      highlightedToolItemId: clearHighlight ? null : current.highlightedToolItemId,
      archivedViewingThreadKey: clearArchived ? null : current.archivedViewingThreadKey,
    };
  });
}
