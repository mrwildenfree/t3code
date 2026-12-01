import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { AttachmentGalleryView } from "./AttachmentGalleryView";
import { AttachmentInspectorDialog } from "./AttachmentInspectorDialog";
import {
  closeMediaGallery,
  setMediaGalleryEnvironment,
  useMediaGalleryStore,
} from "./mediaGalleryStore";

export function MediaGalleryDialogHost() {
  const gt = useGT();
  const galleryModal = useMediaGalleryStore((store) => store.galleryModal);
  const { environments } = useEnvironments();
  const readableEnvironmentIds = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);

  const eligibleEnvironments = environments.filter(
    (env) =>
      env.serverConfig?.environment.capabilities.attachmentLibrary === true &&
      readableEnvironmentIds.has(env.environmentId),
  );

  const requestedEnvironmentId = galleryModal.selectedEnvironmentId ?? galleryModal.environmentId;
  const requestedEnvironmentMissing =
    requestedEnvironmentId !== null &&
    !eligibleEnvironments.some((env) => env.environmentId === requestedEnvironmentId);
  const activeEnvironment = requestedEnvironmentMissing
    ? null
    : (eligibleEnvironments.find((env) => env.environmentId === requestedEnvironmentId) ??
      eligibleEnvironments[0] ??
      null);

  const activeEnvironmentId = activeEnvironment?.environmentId ?? null;

  return (
    <>
      <Dialog
        open={galleryModal.open}
        onOpenChange={(open) => {
          if (!open) {
            closeMediaGallery();
          }
        }}
      >
        <DialogPopup
          data-app-modal="true"
          data-media-gallery-dialog="true"
          className="sm:max-w-5xl max-h-[88dvh] overflow-hidden"
        >
          <div className="flex min-h-0 flex-1 flex-col gap-4 p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3 pe-8">
              <DialogTitle>
                <T>Media & uploads</T>
              </DialogTitle>

              {eligibleEnvironments.length > 0 &&
              (eligibleEnvironments.length > 1 || requestedEnvironmentMissing) ? (
                <ToggleGroup
                  value={activeEnvironmentId ? [activeEnvironmentId] : []}
                  onValueChange={(values) => {
                    const nextId = values[0];
                    const nextEnv =
                      typeof nextId === "string"
                        ? eligibleEnvironments.find((env) => env.environmentId === nextId)
                        : undefined;
                    if (nextEnv) {
                      setMediaGalleryEnvironment(nextEnv.environmentId);
                    }
                  }}
                  aria-label={gt("Environment")}
                >
                  {eligibleEnvironments.map((env) => (
                    <ToggleGroupItem key={env.environmentId} value={env.environmentId}>
                      {env.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              ) : null}
            </div>

            <div ref={setScrollRoot} className="min-h-0 flex-1 overflow-y-auto pe-1">
              {activeEnvironmentId !== null ? (
                <AttachmentGalleryView
                  key={`${activeEnvironmentId}:${galleryModal.initialProjectIds?.join(",") ?? ""}:${galleryModal.initialScope ?? ""}:${galleryModal.initialQuery}:${galleryModal.initialKind}:${galleryModal.initialSource}`}
                  environmentId={activeEnvironmentId}
                  projectIds={
                    activeEnvironmentId === galleryModal.environmentId
                      ? galleryModal.initialProjectIds
                      : null
                  }
                  initialScope={
                    activeEnvironmentId === galleryModal.environmentId
                      ? galleryModal.initialScope
                      : null
                  }
                  initialQuery={galleryModal.initialQuery}
                  initialKind={galleryModal.initialKind}
                  initialSource={galleryModal.initialSource}
                  variant="modal"
                  scrollRoot={scrollRoot}
                />
              ) : requestedEnvironmentMissing && eligibleEnvironments.length > 0 ? (
                <div className="space-y-3 rounded-xl border border-border/70 bg-card/40 p-6 text-center text-xs text-muted-foreground">
                  <p>
                    <T>
                      Upload gallery is unavailable on the selected environment. Choose an available
                      environment above.
                    </T>
                  </p>
                </div>
              ) : (
                <p className="rounded-xl border border-border/70 bg-card/40 p-6 text-center text-xs text-muted-foreground">
                  <T>Upload gallery is not supported on the current environment.</T>
                </p>
              )}
            </div>
          </div>
        </DialogPopup>
      </Dialog>

      <AttachmentInspectorDialog />
    </>
  );
}
