import { useAtomValue } from "@effect/atom-react";
import { arrayElementsEqual, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";

export interface AttachmentLibraryDelegatedVisibility {
  readonly anyEnvironmentHiding: boolean;
  readonly excludeThreadIds: ReadonlyArray<ThreadId>;
  readonly visibleDelegatedThreadIds: ReadonlyArray<ThreadId>;
}

const NO_THREAD_IDS: ReadonlyArray<ThreadId> = [];
const NO_DELEGATED_VISIBILITY: AttachmentLibraryDelegatedVisibility = {
  anyEnvironmentHiding: false,
  excludeThreadIds: NO_THREAD_IDS,
  visibleDelegatedThreadIds: NO_THREAD_IDS,
};

const attachmentLibraryDelegatedVisibilityAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): AttachmentLibraryDelegatedVisibility => {
    const anyEnvironmentHiding = get(environmentThreadShells.anyEnvironmentHidingAtom);
    if (!anyEnvironmentHiding) {
      return NO_DELEGATED_VISIBILITY;
    }
    const hiddenKeys = get(environmentThreadShells.hiddenThreadKeysAtom);
    const threads = get(environmentThreadShells.environmentThreadsAtom(environmentId));
    const exclude: ThreadId[] = [];
    const visibleDelegated: ThreadId[] = [];
    for (const thread of threads) {
      const key = threadKey({ environmentId, threadId: thread.id });
      if (hiddenKeys.has(key)) {
        exclude.push(thread.id);
      } else if (thread.delegatedFrom !== undefined) {
        visibleDelegated.push(thread.id);
      }
    }
    return {
      anyEnvironmentHiding: true,
      excludeThreadIds: exclude.length > 0 ? exclude.toSorted() : NO_THREAD_IDS,
      visibleDelegatedThreadIds:
        visibleDelegated.length > 0 ? visibleDelegated.toSorted() : NO_THREAD_IDS,
    };
  }).pipe(
    Atom.withEquality(
      (a: AttachmentLibraryDelegatedVisibility, b: AttachmentLibraryDelegatedVisibility) =>
        a.anyEnvironmentHiding === b.anyEnvironmentHiding &&
        arrayElementsEqual(a.excludeThreadIds, b.excludeThreadIds) &&
        arrayElementsEqual(a.visibleDelegatedThreadIds, b.visibleDelegatedThreadIds),
    ),
    Atom.withLabel(`attachment-library-visibility:${environmentId}`),
  ),
);

export function useAttachmentLibraryVisibility(
  environmentId: EnvironmentId,
  fallbackHiddenTags?: ReadonlyArray<string> | null,
) {
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const liveHiddenTags = useAtomValue(serverEnvironment.hiddenThreadTagsAtom(environmentId));
  const delegated = useAtomValue(attachmentLibraryDelegatedVisibilityAtom(environmentId));
  const hiddenTags = liveHiddenTags ?? fallbackHiddenTags ?? null;
  const ready = serverSettings !== null || fallbackHiddenTags !== undefined;
  const visibilityKey = `${hiddenTags === null ? "" : hiddenTags.join("\u0001")}\0${delegated.anyEnvironmentHiding ? "1" : "0"}\0${delegated.excludeThreadIds.join(",")}\0${delegated.visibleDelegatedThreadIds.join(",")}`;
  return {
    ready,
    hiddenTags,
    anyEnvironmentHiding: delegated.anyEnvironmentHiding,
    excludeThreadIds: delegated.excludeThreadIds,
    visibleDelegatedThreadIds: delegated.visibleDelegatedThreadIds,
    visibilityKey,
  };
}
