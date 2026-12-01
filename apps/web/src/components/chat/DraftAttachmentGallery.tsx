import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { EyeOffIcon, ImagesIcon } from "lucide-react";
import { useState } from "react";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  AttachmentGalleryView,
  type AttachmentGalleryViewHeaderState,
} from "./AttachmentGalleryView";
import { openMediaGallery } from "./mediaGalleryStore";

export function DraftAttachmentGallery({
  environmentId,
  projectId,
  scrollRoot,
  onHasAnyUploadsChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly scrollRoot: HTMLElement | null;
  readonly onHasAnyUploadsChange?: (hasAny: boolean) => void;
}) {
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [hasAnyUploads, setHasAnyUploads] = useState<boolean | null>(null);
  const [draftFilters, setDraftFilters] = useState<AttachmentGalleryViewHeaderState>({
    source: "uploads",
    scope: "all",
    kind: "all",
    query: "",
  });

  const handleHasAnyChange = (hasAny: boolean) => {
    setHasAnyUploads(hasAny);
    onHasAnyUploadsChange?.(hasAny);
  };

  const handleHide = () => {
    updateSettings({ showRecentUploadsOnNewThreads: false });
    toastManager.add({
      type: "info",
      title: gt("Recent uploads hidden on new threads"),
      description: gt(
        "Re-enable anytime in Settings → Chat, or browse anytime from the command palette.",
      ),
    });
  };

  return (
    <section
      aria-label={gt("Recent uploads")}
      data-draft-attachment-gallery="true"
      className={hasAnyUploads === false ? "hidden" : "pt-8 pb-8"}
    >
      <div className="border-t border-border/60 pt-5">
        <AttachmentGalleryView
          environmentId={environmentId}
          projectId={projectId}
          variant="inline"
          scrollRoot={scrollRoot}
          onFilterStateChange={setDraftFilters}
          onHasAnyUploadsChange={handleHasAnyChange}
          headerLeading={
            <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
              <T>Recent uploads</T>
            </h2>
          }
          headerActions={
            <>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  openMediaGallery({
                    environmentId,
                    initialProjectId: projectId,
                    initialScope: projectId !== null ? draftFilters.scope : "all",
                    initialKind: draftFilters.kind,
                    initialSource: draftFilters.source,
                    initialQuery: draftFilters.query,
                  })
                }
              >
                <ImagesIcon aria-hidden="true" />
                <span>
                  <T>View all</T>
                </span>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt("Hide recent uploads on new threads")}
                onClick={handleHide}
              >
                <EyeOffIcon aria-hidden="true" />
                <span>
                  <T>Hide</T>
                </span>
              </Button>
            </>
          }
        />
      </div>
    </section>
  );
}
