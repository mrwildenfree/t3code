// @effect-diagnostics nodeBuiltinImport:off -- fractional mtimes and incremental hashes distinguish same-size revisions without buffering large files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveAttachmentPathByIdAsync } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { visibleOccurrences } from "./attachmentLibraryQuery.ts";

const encodeNumberArray = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.Number)));

interface Identity {
  sha256: string | null;
  actual_size_bytes: number | null;
  file_mtime_ms: number | null;
  file_dev: string | null;
  file_ino: string | null;
  file_ctime_ms: number | null;
  width: number | null;
  height: number | null;
  state: "verified" | "missing" | "unreadable";
}
type CachedIdentity = Omit<Identity, "state"> & { state: Identity["state"] | null };
type Observation =
  | {
      state: "verified";
      path: string;
      size: number;
      mtime: number;
      dev: string;
      ino: string;
      ctime: number;
    }
  | { state: "missing" | "unreadable" };

function isCurrent(
  prior: CachedIdentity | undefined,
  file: Observation,
  hash: boolean,
  dimensions: boolean,
) {
  if (!prior || prior.state !== file.state) return false;
  return (
    file.state !== "verified" ||
    (file.size === prior.actual_size_bytes &&
      file.mtime === prior.file_mtime_ms &&
      prior.file_dev === file.dev &&
      prior.file_ino === file.ino &&
      prior.file_ctime_ms === file.ctime &&
      (!hash || prior.sha256 !== null) &&
      (!dimensions || prior.width !== null))
  );
}

export const FULL_REFRESH_TTL_MS = 60_000;

export const makeIdentityResolverWithHooks = Effect.fn("AttachmentLibrary.makeIdentityResolver")(
  function* (hooks?: { readonly onObserveFile?: (attachmentId: string) => void }) {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const locks = yield* KeyedLock.make<string>();
    const io = yield* Semaphore.make(4);
    const fullRefreshLock = yield* Semaphore.make(1);
    let lastUncachedCheckRevision: number | null = null;
    let lastFullRefreshAtMs: number | null = null;
    let lastAttachmentsDirStamp: string | null = null;
    let lastToolCheckRevision: number | null = null;
    let lastToolFullRefresh: { readonly stamp: string; readonly at: number } | null = null;

    const observeAttachmentsDirStamp = () =>
      Effect.promise(async () => {
        try {
          const info = await NodeFSP.lstat(attachmentsDir, { bigint: true });
          return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
        } catch {
          return "missing";
        }
      });

    const observe = Effect.fn("AttachmentLibrary.observeFile")(function* (attachmentId: string) {
      hooks?.onObserveFile?.(attachmentId);
      return yield* Effect.tryPromise({
        try: async (): Promise<Observation> => {
          const path = await resolveAttachmentPathByIdAsync({ attachmentsDir, attachmentId });
          if (path === null) return { state: "missing" } as const;
          const stat = await NodeFSP.lstat(path, { bigint: true });
          if (!stat.isFile()) return { state: "unreadable" };
          await NodeFSP.access(path, NodeFS.constants.R_OK);
          return {
            state: "verified",
            path,
            size: Number(stat.size),
            mtime: Number(stat.mtimeMs),
            dev: stat.dev.toString(),
            ino: stat.ino.toString(),
            ctime: Number(stat.ctimeMs),
          };
        },
        catch: (cause): Observation => ({
          state:
            cause instanceof Error && "code" in cause && cause.code === "ENOENT"
              ? "missing"
              : "unreadable",
        }),
      }).pipe(Effect.catch((file) => Effect.succeed(file)));
    });

    const refresh = Effect.fn("AttachmentLibrary.refreshIdentity")(
      function* (attachmentId: string, hash: boolean, dimensions = false) {
        // Another request may already have finished the stream while this request waited for the ID.
        const [prior] =
          yield* sql<Identity>`SELECT * FROM orchestration_v2_attachment_identities WHERE attachment_id=${attachmentId}`;
        const file = yield* observe(attachmentId);
        if (isCurrent(prior, file, hash, dimensions)) return;
        const unchanged = file.state === "verified" && isCurrent(prior, file, false, false);
        const keep = unchanged || file.state !== "verified";
        const next: Identity = {
          state: file.state,
          sha256: keep ? (prior?.sha256 ?? null) : null,
          width: keep ? (prior?.width ?? null) : null,
          height: keep ? (prior?.height ?? null) : null,
          actual_size_bytes:
            file.state === "verified" ? file.size : (prior?.actual_size_bytes ?? null),
          file_mtime_ms: file.state === "verified" ? file.mtime : null,
          file_dev: file.state === "verified" ? file.dev : null,
          file_ino: file.state === "verified" ? file.ino : null,
          file_ctime_ms: file.state === "verified" ? file.ctime : null,
        };
        if (
          file.state === "verified" &&
          ((hash && !next.sha256) || (dimensions && next.width === null))
        ) {
          const read = yield* Effect.result(
            Effect.gen(function* () {
              if (hash && !next.sha256) {
                const digest = NodeCrypto.createHash("sha256");
                yield* Stream.runForEach(fs.stream(file.path), (chunk) =>
                  Effect.sync(() => void digest.update(chunk)),
                );
                next.sha256 = digest.digest("hex");
              }
              if (dimensions && next.width === null) {
                const bytes = yield* Stream.runCollect(
                  fs.stream(file.path, { bytesToRead: IMAGE_DIMENSIONS_HEADER_BYTES }),
                );
                const measured = readImageDimensions(Buffer.concat(bytes));
                next.width = measured?.width ?? 0;
                next.height = measured?.height ?? 0;
              }
            }),
          );
          const after = yield* observe(attachmentId);
          if (
            read._tag === "Failure" ||
            after.state !== "verified" ||
            after.mtime !== file.mtime ||
            after.size !== file.size ||
            after.dev !== file.dev ||
            after.ino !== file.ino ||
            after.ctime !== file.ctime
          ) {
            next.state = after.state === "missing" ? "missing" : "unreadable";
            next.sha256 = null;
            next.width = null;
            next.height = null;
            next.file_mtime_ms = null;
            next.file_dev = null;
            next.file_ino = null;
            next.file_ctime_ms = null;
          }
        }
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO orchestration_v2_attachment_identities
      (attachment_id, sha256, actual_size_bytes, file_mtime_ms, file_dev, file_ino, file_ctime_ms, width, height, state, checked_at)
      SELECT ${attachmentId}, ${next.sha256}, ${next.actual_size_bytes}, ${next.file_mtime_ms},
        ${next.file_dev}, ${next.file_ino}, ${next.file_ctime_ms},
        ${next.width}, ${next.height}, ${next.state}, ${now}
      WHERE EXISTS (SELECT 1 FROM orchestration_v2_projection_message_attachments WHERE attachment_id = ${attachmentId})
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_tool_attachments WHERE attachment_id = ${attachmentId})
      ON CONFLICT(attachment_id) DO UPDATE SET sha256=excluded.sha256, actual_size_bytes=excluded.actual_size_bytes,
        file_mtime_ms=excluded.file_mtime_ms, file_dev=excluded.file_dev, file_ino=excluded.file_ino,
        file_ctime_ms=excluded.file_ctime_ms, width=excluded.width, height=excluded.height,
        state=excluded.state, checked_at=excluded.checked_at`;
      },
      (effect, id) => locks.withLock(id, io.withPermit(effect)),
    );

    const refreshLibrary = Effect.fn("AttachmentLibrary.refreshIdentities")(function* (options?: {
      readonly includeToolFiles?: boolean;
      readonly onlyUncached?: boolean;
    }) {
      yield* fullRefreshLock.withPermits(1)(
        Effect.gen(function* () {
          const [revBefore] = yield* NodeSqliteClient.readOnly(
            sql<{
              projection_revision: number;
            }>`SELECT projection_revision FROM attachment_library_revision`,
          );
          const dirStamp = options?.onlyUncached ? null : yield* observeAttachmentsDirStamp();
          const now = options?.onlyUncached ? null : yield* Clock.currentTimeMillis;
          if (options?.includeToolFiles) {
            const toolFullScan =
              dirStamp !== null &&
              now !== null &&
              (lastToolFullRefresh === null ||
                dirStamp !== lastToolFullRefresh.stamp ||
                now - lastToolFullRefresh.at >= FULL_REFRESH_TTL_MS);
            if (toolFullScan || revBefore?.projection_revision !== lastToolCheckRevision) {
              const toolFiles = yield* NodeSqliteClient.readOnly(sql<{ attachment_id: string }>`
                ${visibleOccurrences(sql, { source: "agent" })}
                SELECT DISTINCT e.attachment_id FROM eligible e
                WHERE e.tool_output_json IS NOT NULL AND e.slot = 0
                ${
                  toolFullScan
                    ? sql``
                    : sql`AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_attachment_identities i WHERE i.attachment_id = e.attachment_id)`
                }`);
              yield* Effect.forEach(toolFiles, (file) => refresh(file.attachment_id, false), {
                concurrency: 4,
                discard: true,
              });
              if (toolFullScan) lastToolFullRefresh = { stamp: dirStamp, at: now };
              lastToolCheckRevision = revBefore?.projection_revision ?? null;
            }
          }
          const needsFullScan =
            !options?.onlyUncached &&
            (lastFullRefreshAtMs === null ||
              dirStamp !== lastAttachmentsDirStamp ||
              now! - lastFullRefreshAtMs >= FULL_REFRESH_TTL_MS);
          const effectiveOnlyUncached = options?.onlyUncached === true || !needsFullScan;
          if (
            effectiveOnlyUncached &&
            revBefore &&
            revBefore.projection_revision === lastUncachedCheckRevision
          ) {
            return;
          }
          const candidates = yield* NodeSqliteClient.readOnly(sql<
            CachedIdentity & { attachment_id: string; size_bytes: number }
          >`
          ${visibleOccurrences(sql, { source: "messages" })} SELECT ids.*, i.sha256, i.actual_size_bytes, i.file_mtime_ms, i.file_dev, i.file_ino, i.file_ctime_ms, i.width, i.height, i.state
          FROM (SELECT attachment_id, max(size_bytes) AS size_bytes FROM eligible GROUP BY attachment_id) ids
          LEFT JOIN orchestration_v2_attachment_identities i USING(attachment_id)`);
          const knownSizes = new Map<number, number>();
          for (const candidate of candidates) {
            const size = candidate.actual_size_bytes ?? candidate.size_bytes;
            knownSizes.set(size, (knownSizes.get(size) ?? 0) + 1);
          }
          const toCheck = effectiveOnlyUncached
            ? candidates.filter(
                (candidate) =>
                  candidate.state === null ||
                  (candidate.state === "verified" &&
                    candidate.sha256 === null &&
                    (knownSizes.get(candidate.actual_size_bytes ?? candidate.size_bytes) ?? 0) > 1),
              )
            : candidates;
          if (toCheck.length > 0) {
            const observations = yield* Effect.forEach(
              toCheck,
              (candidate) => io.withPermit(observe(candidate.attachment_id)),
              { concurrency: 4 },
            );
            const observedSizes = new Map<number, number>(knownSizes);
            toCheck.forEach((candidate, index) => {
              const file = observations[index]!;
              const prevSize = candidate.actual_size_bytes ?? candidate.size_bytes;
              const nextSize = file.state === "verified" ? file.size : prevSize;
              if (nextSize !== prevSize) {
                observedSizes.set(prevSize, Math.max(0, (observedSizes.get(prevSize) ?? 1) - 1));
                observedSizes.set(nextSize, (observedSizes.get(nextSize) ?? 0) + 1);
              }
            });
            yield* Effect.forEach(
              toCheck,
              (candidate, index) => {
                const file = observations[index]!;
                const size =
                  file.state === "verified"
                    ? file.size
                    : (candidate.actual_size_bytes ?? candidate.size_bytes);
                const hash = (observedSizes.get(size) ?? 0) > 1;
                return isCurrent(candidate, file, hash, false)
                  ? Effect.void
                  : refresh(candidate.attachment_id, hash);
              },
              { concurrency: 4, discard: true },
            );
          }
          if (!effectiveOnlyUncached) {
            lastAttachmentsDirStamp = dirStamp;
            lastFullRefreshAtMs = now;
          }
          const [revAfter] = yield* NodeSqliteClient.readOnly(
            sql<{
              projection_revision: number;
            }>`SELECT projection_revision FROM attachment_library_revision`,
          );
          if (revAfter) lastUncachedCheckRevision = revAfter.projection_revision;
        }),
      );
    });

    const refreshGroup = Effect.fn("AttachmentLibrary.refreshGroup")(function* (input: {
      readonly groupKey: string;
      readonly fallbackAttachmentId?: string;
    }) {
      if (input.groupKey.startsWith("tool:")) {
        const toolFiles = yield* NodeSqliteClient.readOnly(sql<{ attachment_id: string }>`
          ${visibleOccurrences(sql, { source: "agent" })}
          SELECT DISTINCT attachment_id FROM eligible
          WHERE group_key = ${input.groupKey} AND tool_output_json IS NOT NULL AND slot = 0`);
        yield* Effect.forEach(toolFiles, (file) => refresh(file.attachment_id, false), {
          concurrency: 4,
          discard: true,
        });
        return;
      }
      const candidates = yield* NodeSqliteClient.readOnly(sql<
        CachedIdentity & { attachment_id: string; size_bytes: number; group_key: string }
      >`
      ${visibleOccurrences(sql, { source: "messages" })} SELECT ids.*, i.sha256, i.actual_size_bytes, i.file_mtime_ms, i.file_dev, i.file_ino, i.file_ctime_ms, i.width, i.height, i.state
      FROM (
        SELECT attachment_id, max(size_bytes) AS size_bytes, min(group_key) AS group_key
        FROM eligible
        WHERE group_key = ${input.groupKey}
          ${input.fallbackAttachmentId ? sql`OR attachment_id = ${input.fallbackAttachmentId}` : sql``}
        GROUP BY attachment_id
      ) ids
      LEFT JOIN orchestration_v2_attachment_identities i USING(attachment_id)`);
      if (candidates.length === 0) return;
      const targetSizes = new Set(candidates.map((c) => c.actual_size_bytes ?? c.size_bytes));
      const encodedTargetSizes = yield* encodeNumberArray([...targetSizes]).pipe(Effect.orDie);
      const bucketPeers = yield* NodeSqliteClient.readOnly(sql<{
        attachment_id: string;
        size_bytes: number;
        sha256: string | null;
        actual_size_bytes: number | null;
        file_mtime_ms: number | null;
        file_dev: string | null;
        file_ino: string | null;
        file_ctime_ms: number | null;
        width: number | null;
        height: number | null;
        state: Identity["state"] | null;
      }>`
      ${visibleOccurrences(sql, { source: "messages" })} SELECT ids.attachment_id, ids.size_bytes, i.sha256, i.actual_size_bytes, i.file_mtime_ms, i.file_dev, i.file_ino, i.file_ctime_ms, i.width, i.height, i.state
      FROM (SELECT attachment_id, max(size_bytes) AS size_bytes FROM eligible GROUP BY attachment_id) ids
      LEFT JOIN orchestration_v2_attachment_identities i USING(attachment_id)
      WHERE coalesce(i.actual_size_bytes, ids.size_bytes) IN (SELECT value FROM json_each(${encodedTargetSizes}))`);
      const observations = yield* Effect.forEach(
        bucketPeers,
        (candidate) => io.withPermit(observe(candidate.attachment_id)),
        { concurrency: 4 },
      );
      const counts = new Map<number, number>();
      bucketPeers.forEach((candidate, index) => {
        const file = observations[index]!;
        const size =
          file.state === "verified"
            ? file.size
            : (candidate.actual_size_bytes ?? candidate.size_bytes);
        counts.set(size, (counts.get(size) ?? 0) + 1);
      });
      yield* Effect.forEach(
        bucketPeers,
        (candidate, index) => {
          const file = observations[index]!;
          const size =
            file.state === "verified"
              ? file.size
              : (candidate.actual_size_bytes ?? candidate.size_bytes);
          const hash = (counts.get(size) ?? 0) > 1;
          return isCurrent(candidate, file, hash, false)
            ? Effect.void
            : refresh(candidate.attachment_id, hash);
        },
        { concurrency: 4, discard: true },
      );
    });

    return { refreshLibrary, refreshGroup, refresh };
  },
);

export const makeIdentityResolver = makeIdentityResolverWithHooks();
