import type {
  AttachmentLibraryGroupItem,
  AttachmentLibraryKind,
  AttachmentLibrarySource,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import { create } from "zustand";

export interface MediaGalleryModalState {
  readonly open: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly initialProjectIds: ReadonlyArray<ProjectId> | null;
  readonly initialScope: "all" | "project" | null;
  readonly initialQuery: string;
  readonly initialKind: AttachmentLibraryKind;
  readonly initialSource: AttachmentLibrarySource;
}

export interface AttachmentInspectorFilters {
  readonly source?: AttachmentLibrarySource;
  readonly projectId?: ProjectId | null;
  readonly projectIds?: ReadonlyArray<ProjectId> | null;
  readonly includeArchived: boolean;
  readonly hiddenTags: ReadonlyArray<string> | null;
}

export interface AttachmentInspectorState {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<AttachmentLibraryGroupItem>;
  readonly selectedIndex: number;
  readonly filters?: AttachmentInspectorFilters | undefined;
}

interface MediaGalleryStoreState {
  readonly galleryModal: MediaGalleryModalState;
  readonly inspector: AttachmentInspectorState | null;
}

const INITIAL_MEDIA_GALLERY_STATE: MediaGalleryStoreState = {
  galleryModal: {
    open: false,
    environmentId: null,
    selectedEnvironmentId: null,
    initialProjectIds: null,
    initialScope: null,
    initialQuery: "",
    initialKind: "all",
    initialSource: "uploads",
  },
  inspector: null,
};

export const useMediaGalleryStore = create<MediaGalleryStoreState>(
  () => INITIAL_MEDIA_GALLERY_STATE,
);

function normalizeInitialProjectIds(input?: {
  readonly initialProjectId?: ProjectId | null;
  readonly initialProjectIds?: ReadonlyArray<ProjectId> | null;
}): ReadonlyArray<ProjectId> | null {
  if (input?.initialProjectIds && input.initialProjectIds.length > 0) {
    return Array.from(new Set(input.initialProjectIds)).toSorted() as ReadonlyArray<ProjectId>;
  }
  if (input?.initialProjectId) {
    return [input.initialProjectId];
  }
  return null;
}

export function openMediaGallery(input?: {
  readonly environmentId?: EnvironmentId | null;
  readonly initialProjectId?: ProjectId | null;
  readonly initialProjectIds?: ReadonlyArray<ProjectId> | null;
  readonly initialScope?: "all" | "project" | null;
  readonly initialQuery?: string;
  readonly initialKind?: AttachmentLibraryKind;
  readonly initialSource?: AttachmentLibrarySource;
}): void {
  const requestedEnvironmentId = input?.environmentId ?? null;
  const initialProjectIds = normalizeInitialProjectIds(input);
  useMediaGalleryStore.setState((current) => ({
    ...current,
    galleryModal: {
      open: true,
      environmentId: requestedEnvironmentId,
      selectedEnvironmentId: requestedEnvironmentId,
      initialProjectIds,
      initialScope: initialProjectIds ? (input?.initialScope ?? null) : null,
      initialQuery: input?.initialQuery ?? "",
      initialKind: input?.initialKind ?? "all",
      initialSource: input?.initialSource ?? "uploads",
    },
  }));
}

export function setMediaGalleryEnvironment(environmentId: EnvironmentId): void {
  useMediaGalleryStore.setState((current) => ({
    ...current,
    galleryModal: {
      ...current.galleryModal,
      selectedEnvironmentId: environmentId,
    },
  }));
}

export function closeMediaGallery(): void {
  useMediaGalleryStore.setState((current) => ({
    ...current,
    galleryModal: {
      open: false,
      environmentId: null,
      selectedEnvironmentId: null,
      initialProjectIds: null,
      initialScope: null,
      initialQuery: "",
      initialKind: "all",
      initialSource: "uploads",
    },
  }));
}

export function openAttachmentInspector(input: {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<AttachmentLibraryGroupItem>;
  readonly selectedIndex: number;
  readonly filters?: AttachmentInspectorFilters;
}): void {
  if (input.items.length === 0) return;
  const clamped = Math.max(0, Math.min(input.selectedIndex, input.items.length - 1));
  useMediaGalleryStore.setState((current) => ({
    ...current,
    inspector: {
      environmentId: input.environmentId,
      items: input.items,
      selectedIndex: clamped,
      ...(input.filters !== undefined ? { filters: input.filters } : {}),
    },
  }));
}

export function closeAttachmentInspector(): void {
  useMediaGalleryStore.setState((current) =>
    current.inspector === null ? current : { ...current, inspector: null },
  );
}

export function stepAttachmentInspector(delta: number): void {
  useMediaGalleryStore.setState((current) => {
    if (!current.inspector || current.inspector.items.length <= 1) return current;
    const nextIndex = current.inspector.selectedIndex + delta;
    if (nextIndex < 0 || nextIndex >= current.inspector.items.length) return current;
    return {
      ...current,
      inspector: {
        ...current.inspector,
        selectedIndex: nextIndex,
      },
    };
  });
}
