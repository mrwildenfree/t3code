import type { AttachmentLibraryGroupItem, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FilmIcon, ImageOffIcon, Volume2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAssetUrlState } from "../../assets/assetUrls";
import { useTheme } from "../../hooks/useTheme";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "~/lib/utils";
import { AttachmentImage } from "../media/AttachmentImage";
import { RelativeTime } from "../RelativeTime";
import { PierreEntryIcon } from "./PierreEntryIcon";

function attachmentExtensionLabel(name: string, mimeType: string): string {
  const match = /\.([a-z0-9]{1,8})$/i.exec(name);
  if (match?.[1]) return match[1].toUpperCase();
  const subtype = mimeType.split("/")[1]?.split("+")[0];
  return subtype ? subtype.toUpperCase() : "FILE";
}

export function AttachmentGalleryCard({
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
  const cardRef = useRef<HTMLButtonElement | null>(null);
  const [nearViewport, setNearViewport] = useState(false);
  const [imageErrorSrc, setImageErrorSrc] = useState<string | null>(null);

  // Defer image asset URL signing until the card enters or nears the viewport.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes viewport intersection once per card so offscreen tiles do not eagerly sign asset URLs
  useEffect(() => {
    if (!item.isImage || !item.fileAvailable || nearViewport) return;
    const node = cardRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: "240px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [item.isImage, item.fileAvailable, nearViewport]);

  const assetState = useAssetUrlState(
    nearViewport && item.isImage && item.fileAvailable ? environmentId : null,
    item.isImage && item.fileAvailable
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
  const isVideo = !item.isImage && item.mimeType.startsWith("video/");
  const isAudio = !item.isImage && item.mimeType.startsWith("audio/");
  const extLabel = attachmentExtensionLabel(item.name, item.mimeType);

  return (
    <button
      ref={cardRef}
      type="button"
      data-attachment-card-key={item.groupKey}
      aria-label={gt("Inspect {name} from {thread}", {
        name: item.name,
        thread: item.latestUsage.threadTitle,
      })}
      onClick={onSelect}
      className={cn(
        "group/card flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-xl border border-border/70 bg-card/60 text-left transition-colors",
        "hover:border-border hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
      )}
    >
      <div className="relative aspect-[4/3] w-full overflow-hidden bg-muted/35">
        {item.isImage && item.fileAvailable && previewSrc && !imageFailed ? (
          <AttachmentImage
            name={item.name}
            mimeType={item.mimeType}
            src={previewSrc}
            alt={item.name}
            decoding="async"
            loading="lazy"
            onError={() => setImageErrorSrc(previewSrc)}
            className="size-full object-cover transition-transform duration-200 group-hover/card:scale-[1.02] motion-reduce:transform-none"
          />
        ) : item.isImage && item.fileAvailable && !imageFailed ? (
          <div className="flex size-full items-center justify-center bg-muted/40">
            <PierreEntryIcon pathValue={item.name} kind="file" theme={resolvedTheme} />
          </div>
        ) : item.isImage ? (
          <div className="flex size-full flex-col items-center justify-center gap-1.5 px-2 text-center text-muted-foreground">
            <ImageOffIcon className="size-5 opacity-70" />
            <span className="text-2xs">{gt("Unavailable")}</span>
          </div>
        ) : (
          <div className="flex size-full flex-col items-center justify-center gap-2 px-3 text-center">
            <span className="flex size-10 items-center justify-center rounded-xl border border-border/70 bg-background/80 text-muted-foreground shadow-xs/5">
              {isVideo ? (
                <FilmIcon className="size-5" />
              ) : isAudio ? (
                <Volume2Icon className="size-5" />
              ) : (
                <PierreEntryIcon pathValue={item.name} kind="file" theme={resolvedTheme} />
              )}
            </span>
            <span className="inline-flex items-center gap-1.5 text-2xs font-medium text-muted-foreground tabular-nums">
              <span>{extLabel}</span>
              <span aria-hidden="true">·</span>
              <span>{formatBytes(item.sizeBytes)}</span>
            </span>
          </div>
        )}

        {item.usageCount > 1 ? (
          <span
            aria-label={gt("{count, plural, one {{count} use} other {{count} uses}}", {
              count: item.usageCount,
            })}
            className="pointer-events-none absolute top-2 right-2 rounded-full border border-border/60 bg-background/88 px-1.5 py-0.5 text-2xs font-medium text-foreground tabular-nums backdrop-blur-xs"
          >
            {item.usageCount}×
          </span>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-col gap-0.5 px-2.5 py-2">
        <span className="truncate text-xs font-medium text-foreground">{item.name}</span>
        <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{item.latestUsage.threadTitle}</span>
          <span className="shrink-0 tabular-nums">
            <RelativeTime timestamp={item.latestUsedAt} />
          </span>
        </div>
      </div>
    </button>
  );
}
