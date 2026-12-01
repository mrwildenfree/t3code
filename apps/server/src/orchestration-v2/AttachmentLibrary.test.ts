import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AttachmentLibraryGetUsagesResult,
  AttachmentLibraryListResult,
  AuthOrchestrationReadScope,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  TurnItemId,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AttachmentLibrary from "./AttachmentLibrary.ts";

const encodePage = Schema.encodeSync(Schema.fromJsonString(AttachmentLibraryListResult));
const isList = Schema.is(AttachmentLibraryListResult);
const isDetail = Schema.is(AttachmentLibraryGetUsagesResult);
const services = AttachmentLibrary.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest("/workspace", { prefix: "t3-attachment-library-" })),
);
const fixture = services.pipe(Layer.provideMerge(NodeServices.layer));
const at = "2026-11-01T00:00:00.000Z";
const file = (id: string, sizeBytes = 3, name = id, mimeType = "text/plain", type = "file") => ({
  id,
  type,
  name,
  mimeType,
  sizeBytes,
});
const json = (value: unknown) => JSON.stringify(value);

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const library = yield* AttachmentLibrary.AttachmentLibrary;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const write = (id: string, bytes: string | Uint8Array, ext = ".bin") =>
    fs.writeFile(
      path.join(attachmentsDir, id + ext),
      typeof bytes === "string" ? Buffer.from(bytes) : bytes,
    );
  const project = (id: string, title: string) => sql`INSERT INTO projection_projects
    (project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES (${id},${title},'/work','[]',${at},${at})`;
  const thread = (
    id: string,
    projectId = "p",
    props: {
      lineage?: object;
      forkedFrom?: object;
      historyOrigin?: string;
      tags?: string[];
      delegatedFrom?: object;
      title?: string;
    } = {},
    membership: string[] | null = null,
  ) => sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json,fork_run_ids_json)
    VALUES (${id},${projectId},${props.title ?? "Thread " + id},'replay','full-access','default',${at},${at},${json({ branch: "feature", ...props })},${membership ? json(membership) : null})`;
  const message = (
    id: string,
    threadId: string,
    attachments: ReturnType<typeof file>[],
    text = "",
    runId: string | null = null,
    role: "user" | "assistant" = "user",
    createdAt = at,
  ) => sql`INSERT INTO orchestration_v2_projection_messages
    (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
    VALUES (${id},${threadId},${runId},${role},0,${createdAt},${createdAt},${json({ text, attachments })})`;
  const run = (
    id: string,
    threadId: string,
    ordinal: number,
  ) => sql`INSERT INTO orchestration_v2_projection_runs
    (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
    VALUES (${id},${threadId},${ordinal},'replay','completed',${at},'{}')`;
  const item = (
    id: string,
    type: string,
    payload: object,
    ordinal: number,
    runId = "r",
  ) => sql`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
    VALUES (${id},'t',${runId},${ordinal},${type},'completed',${at},${json(payload)})`;
  yield* project("p", "Blue project");
  yield* thread("t");
  return { sql, library, fs, path, attachmentsDir, write, project, thread, message, run, item };
});

it.effect(
  "groups equal bytes across metadata, filters displayed moments, and prefers an available member",
  () =>
    Effect.gen(function* () {
      const { library, sql, write, project, thread, message, fs, path, attachmentsDir } =
        yield* setup;
      yield* project("p2", "Red project");
      yield* thread("archive", "p2");
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=${at} WHERE thread_id='archive'`;
      yield* write("a", "abc");
      yield* write("b", "abc");
      yield* write("c", "abd");
      yield* message(
        "first",
        "t",
        [file("a", 3, "budget.csv"), file("a", 3, "budget.csv")],
        "Quarterly totals",
      );
      yield* message(
        "second",
        "archive",
        [file("b", 3, "renamed.heic", "image/heic")],
        "",
        null,
        "user",
        "2026-11-02T00:00:00.000Z",
      );
      yield* message("third", "t", [file("c", 3, "another.csv")]);
      const key = "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
      const list = yield* library.list({});
      assert.isTrue(isList(list));
      assert.strictEqual(list.totalCount, 2);
      assert.deepInclude(list.items[0], {
        groupKey: key,
        attachmentId: "b",
        usageCount: 2,
        threadCount: 2,
        isImage: true,
      });
      for (const query of [
        "budget.csv",
        "IMAGE/HEIC",
        "Thread archive",
        "Red project",
        "quarterly totals",
      ]) {
        const result = yield* library.list({ query });
        assert.deepStrictEqual(
          result.items.map((item) => item.groupKey),
          [key],
        );
      }
      const activeOnly = yield* library.list({ includeArchived: false, query: "budget" });
      assert.deepInclude(activeOnly.items[0], { groupKey: key, threadCount: 1, usageCount: 1 });
      assert.deepInclude(
        (yield* library.list({ projectId: ProjectId.make("p2"), kind: "images" })).items[0],
        { attachmentId: "b", threadCount: 1 },
      );
      assert.strictEqual((yield* library.list({ kind: "files" })).totalCount, 2);
      yield* fs.remove(path.join(attachmentsDir, "b.bin"));
      const after = yield* library.list({});
      assert.deepInclude(after.items[0], { groupKey: key, attachmentId: "a", fileAvailable: true });
      assert.strictEqual(after.items[0]?.latestUsage.messageId, "second");
      const detail = yield* library.getUsages({ groupKey: key, limit: 1 });
      assert.isTrue(isDetail(detail));
      assert.isFalse(detail.usages[0]!.fileAvailable);
      const rest = yield* library.getUsages({ groupKey: key, cursor: detail.nextCursor! });
      assert.deepStrictEqual(
        rest.usages.map((u) => u.target.kind === "message" && u.target.slot),
        [0, 1],
      );
    }).pipe(Effect.provide(fixture)),
);

it.effect("distinguishes missing, empty, unreadable and extension-mismatched assets", () =>
  Effect.gen(function* () {
    const { sql, library, write, message, fs, path, attachmentsDir } = yield* setup;
    const mismatch = "thread-12345678-1234-1234-1234-123456789abc-txt";
    yield* write(mismatch, "abc", ".png");
    yield* write("zero", "");
    yield* fs.makeDirectory(path.join(attachmentsDir, "directory.bin"));
    yield* message("m", "t", [
      file(mismatch),
      file("missing"),
      file("zero", 0),
      file("directory"),
      file("legacy", 1, "scan.tiff", "application/octet-stream"),
      file("unknown", 1, "scan.svg", "image/svg+xml", "future"),
    ]);
    const list = yield* library.list({});
    assert.deepStrictEqual(
      list.items.filter((i) => i.fileAvailable).map((i) => i.attachmentId),
      ["zero"],
    );
    assert.deepStrictEqual(
      (yield* library.list({ kind: "images" })).items.map((i) => i.attachmentId),
      ["legacy"],
    );
    assert.deepStrictEqual(
      yield* sql`SELECT state FROM orchestration_v2_attachment_identities WHERE attachment_id='directory'`,
      [{ state: "unreadable" }],
    );
    assert.strictEqual(
      (yield* Effect.flip(library.getUsages({ groupKey: "id:absent" })))._tag,
      "AttachmentLibraryGroupNotFoundError",
    );
  }).pipe(Effect.provide(fixture)),
);

it.effect(
  "inherits only the saved fork prefix through deleted ancestors and excludes unlisted destinations",
  () =>
    Effect.gen(function* () {
      const { library, sql, message, thread, run } = yield* setup;
      yield* run("first", "t", 1);
      yield* run("excluded", "t", 2);
      yield* run("cutoff", "t", 3);
      yield* run("late", "t", 4);
      for (const id of ["first", "excluded", "cutoff", "late"])
        yield* message(id, "t", [file(id)], "", id);
      const fork = { forkedFrom: { type: "run", threadId: "t", runId: "cutoff" } };
      yield* thread("fork", "p", fork, ["first", "cutoff"]);
      yield* run("fork-run", "fork", 1);
      yield* thread(
        "nested",
        "p",
        { forkedFrom: { type: "run", threadId: "fork", runId: "fork-run" } },
        ["fork-run"],
      );
      yield* thread("old-fork", "p", fork);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='rolled_back',completed_at='2026-10-01' WHERE run_id='excluded'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${at} WHERE thread_id IN ('t','fork')`;
      for (const [id, lineage] of [
        ["child", { relationshipToParent: "subagent" }],
        ["side", { sideChat: true }],
        ["step", { workflowStep: true }],
      ] as const) {
        yield* thread(id, "p", { lineage, ...fork });
        yield* message("hidden-" + id, id, [file("hidden-" + id)]);
      }
      const page = yield* library.list({});
      assert.deepStrictEqual(
        page.items.map((i) => i.groupKey),
        ["id:cutoff", "id:first"],
      );
      const detail = yield* library.getUsages({ groupKey: "id:first" });
      assert.deepStrictEqual(
        detail.usages.map((u) => [u.displayThreadId, u.sourceThreadId, u.inherited]),
        [
          ["nested", "t", true],
          ["old-fork", "t", true],
        ],
      );
      assert.strictEqual(detail.totalUsages, 1);
    }).pipe(Effect.provide(fixture)),
);

it.effect(
  "uses binary keyset ties, binds cursors to filters and expires them on membership changes",
  () =>
    Effect.gen(function* () {
      const { library, message } = yield* setup;
      yield* message("m", "t", [file("b"), file("A"), file("a")]);
      const p1 = yield* library.list({ limit: 1 });
      const p2 = yield* library.list({ limit: 1, cursor: p1.nextCursor! });
      const p3 = yield* library.list({ cursor: p2.nextCursor! });
      assert.deepStrictEqual(
        [...p1.items, ...p2.items, ...p3.items].map((i) => i.groupKey),
        ["id:A", "id:a", "id:b"],
      );
      assert.isNull(p3.nextCursor);
      for (const input of [{ cursor: "bad" }, { cursor: p1.nextCursor!, kind: "images" as const }])
        assert.strictEqual(
          (yield* Effect.flip(library.list(input)))._tag,
          "AttachmentLibraryInvalidCursorError",
        );
      yield* message("new", "t", [file("new")]);
      assert.strictEqual(
        (yield* Effect.flip(library.list({ cursor: p1.nextCursor! })))._tag,
        "AttachmentLibraryCursorExpiredError",
      );
    }).pipe(Effect.provide(fixture)),
);

it.effect(
  "enriches moments with clean replies, question targets, distinct file paths and cached dimensions",
  () =>
    Effect.gen(function* () {
      const { sql, library, write, message, run, item } = yield* setup;
      const image = file("picture", 10, "tiny.gif", "image/gif", "image");
      yield* write("picture", Buffer.from([71, 73, 70, 56, 57, 97, 16, 0, 12, 0]), ".gif");
      yield* run("r", "t", 1);
      yield* message("async-answer:request", "t", [image], ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, "r");
      yield* message("reply", "t", [], "  All   done. ", "r", "assistant");
      yield* item(
        "ask",
        "user_input_request",
        { questionAnswer: { requestId: "request", attachmentsByQuestionId: { photo: [image] } } },
        1,
      );
      yield* item(
        "edit",
        "file_change",
        { fileName: "a", changes: [{ path: "a" }, { path: "b" }] },
        2,
      );
      yield* item("edit-2", "file_change", { fileName: "a" }, 3);
      for (const [i, type] of [
        "command_execution",
        "dynamic_tool",
        "web_search",
        "subagent",
      ].entries())
        yield* item(type, type, {}, 4 + i);
      const listed = yield* library.list({});
      assert.isNull(listed.items[0]!.dimensions);
      assert.strictEqual(listed.items[0]!.latestUsage.promptSnippet, "");
      assert.strictEqual((yield* library.list({ query: "without additional text" })).totalCount, 0);
      const detail = yield* library.getUsages({ groupKey: "id:picture" });
      assert.deepStrictEqual(detail.dimensions, { width: 16, height: 12 });
      assert.deepInclude(detail.usages[0], {
        runStatus: "completed",
        toolCallCount: 4,
        editedFileCount: 2,
        assistantReplySnippet: "All done.",
        threadBranch: "feature",
        promptSnippet: "",
      });
      assert.deepStrictEqual(detail.usages[0]!.target, {
        kind: "question-answer",
        turnItemId: TurnItemId.make("ask"),
        questionId: "photo",
        attachmentId: "picture",
      });
      assert.deepStrictEqual((yield* library.list({})).items[0]?.dimensions, detail.dimensions);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id=NULL WHERE turn_item_id='ask'`;
      assert.strictEqual(
        (yield* library.getUsages({ groupKey: "id:picture" })).usages[0]?.target.kind,
        "message",
      );
    }).pipe(Effect.provide(fixture)),
);

it.effect("uses only an unambiguous legacy reply before the next prompt", () =>
  Effect.gen(function* () {
    const { library, message } = yield* setup;
    yield* message("legacy", "t", [file("old")], "Explain [data](t3-context://v1/file/ctx_a)");
    yield* message("reply", "t", [], "One answer", null, "assistant", "2026-11-02");
    const first = (yield* library.getUsages({ groupKey: "id:old" })).usages[0]!;
    assert.strictEqual(first.assistantReplySnippet, "One answer");
    assert.strictEqual(first.promptSnippet, "Explain");
    yield* message("other", "t", [], "Also?", null, "assistant", "2026-11-03");
    assert.isNull(
      (yield* library.getUsages({ groupKey: "id:old" })).usages[0]!.assistantReplySnippet,
    );
  }).pipe(Effect.provide(fixture)),
);

it.effect("cuts a UTF-8 page at 64 KiB and resumes at the last returned group", () =>
  Effect.gen(function* () {
    const { library, message, sql } = yield* setup;
    yield* sql`UPDATE projection_projects SET title=${"界".repeat(256)}`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET title=${"界".repeat(256)}`;
    const ids = Array.from({ length: 50 }, (_, i) => "id" + String(i).padStart(2, "0"));
    yield* message(
      "many",
      "t",
      ids.map((id) => file(id, 1, "圖".repeat(255))),
      "文".repeat(240),
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: AttachmentLibraryListResult = yield* library.list({
        limit: 50,
        ...(cursor ? { cursor } : {}),
      });
      assert.isAtMost(Buffer.byteLength(encodePage(page)), 64 * 1024);
      assert.isBelow(page.items.length, 50);
      assert.strictEqual(page.totalCount, 50);
      seen.push(...page.items.map((item) => item.attachmentId));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, ids);
  }).pipe(Effect.provide(fixture)),
);

it.effect(
  "coalesces digest streams and sees an upload committed while hashing outside SQLite",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const streams = new Map<string, number>();
      const tracked = Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        stream: (path, options) =>
          fs.stream(path, options).pipe(
            Stream.onStart(
              Effect.gen(function* () {
                streams.set(path, (streams.get(path) ?? 0) + 1);
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(resume);
              }),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const { library, write, message } = yield* setup;
        yield* write("a", "abc");
        yield* write("b", "abc");
        yield* message("first", "t", [file("a", 3), file("b", 42)]);
        const first = yield* Effect.forkChild(library.list({}));
        yield* Deferred.await(started);
        const second = yield* Effect.forkChild(library.list({}));
        yield* write("new", Buffer.from([71, 73, 70, 56, 57, 97, 4, 0, 5, 0]), ".gif");
        yield* message("new", "t", [file("new", 10, "frame.gif", "image/gif", "image")]);
        yield* Deferred.succeed(resume, undefined);
        for (const page of [yield* Fiber.join(first), yield* Fiber.join(second)]) {
          assert.strictEqual(page.totalCount, 2);
          assert.isTrue(page.items.every((item) => item.fileAvailable));
        }
        assert.deepStrictEqual([...streams.values()], [1, 1]);
        for (let i = 0; i < 2; i++) {
          const detail = yield* library.getUsages({ groupKey: "id:new" });
          assert.deepStrictEqual(detail.dimensions, { width: 4, height: 5 });
        }
        assert.deepStrictEqual([...streams.values()], [1, 1, 1]);
      }).pipe(Effect.provide(services.pipe(Layer.provideMerge(tracked))));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("both RPCs require orchestration read access", () => {
  assert.strictEqual(
    RPC_REQUIRED_SCOPES[ORCHESTRATION_V2_WS_METHODS.listAttachments],
    AuthOrchestrationReadScope,
  );
  assert.strictEqual(
    RPC_REQUIRED_SCOPES[ORCHESTRATION_V2_WS_METHODS.getAttachmentUsages],
    AuthOrchestrationReadScope,
  );
});

it.effect(
  "filters hidden tags (with fail-closed delegated parents), deduplicates question answers, respects usage filters/fallback, and caps usage response bytes",
  () =>
    Effect.gen(function* () {
      const { library, sql, write, message, thread, run } = yield* setup;
      yield* write("secret", "secret-bytes");
      yield* write("delegated", "delegated-bytes");
      yield* write("qa", "qa-bytes");
      yield* write("qaDup", "qa-dup-unique-bytes");
      yield* write("big", "big-bytes");

      yield* thread("hidden", "p", { tags: ["private"] });
      yield* message("m-hidden", "hidden", [file("secret", 12, "secret.png")]);

      yield* thread("remote-child", "p", {
        delegatedFrom: { environmentId: "remote-env", threadId: "remote-parent" },
      });
      yield* message("m-remote", "remote-child", [file("delegated", 15, "delegated.png")]);

      // Provider-native QA without synthetic async-answer message
      yield* run("r-qa", "t", 1);
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('ti-qa', 't', 'r-qa', 1, 'user_input_request', 'completed', '2026-11-02T00:00:00.000Z', ${JSON.stringify(
          {
            type: "user_input_request",
            questions: [{ id: "q1", question: "Need mockup" }],
            questionAnswer: {
              requestId: "req-native",
              answers: { q1: "Uploaded" },
              attachmentsByQuestionId: { q1: [file("qa", 8, "native-qa.bin")] },
              questionTextById: { q1: "Need mockup" },
            },
          },
        )})`;

      // QA with matching async-answer message must deduplicate to a single occurrence
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('ti-qa-dup', 't', 'r-qa', 2, 'user_input_request', 'completed', '2026-11-02T00:00:01.000Z', ${JSON.stringify(
          {
            type: "user_input_request",
            questions: [{ id: "q1", question: "Legacy answer" }],
            questionAnswer: {
              requestId: "req-dup",
              answers: { q1: "Here" },
              attachmentsByQuestionId: { q1: [file("qaDup", 19, "dup-qa.bin")] },
              questionTextById: { q1: "Legacy answer" },
            },
          },
        )})`;
      yield* message(
        "async-answer:req-dup",
        "t",
        [file("qaDup", 19, "dup-qa.bin")],
        "Here",
        "r-qa",
        "user",
        "2026-11-02T00:00:02.000Z",
      );

      const filtered = yield* library.list({ hiddenTags: ["private"] });
      assert.isFalse(filtered.items.some((item) => item.attachmentId === "secret"));
      assert.isFalse(filtered.items.some((item) => item.attachmentId === "delegated"));
      const nativeQaItem = filtered.items.find((item) => item.attachmentId === "qa");
      assert.isDefined(nativeQaItem);
      assert.include(nativeQaItem!.latestUsage.promptSnippet, "Need mockup");

      const dupDetail = yield* library.getUsages({
        groupKey: "id:qaDup",
        hiddenTags: ["private"],
      });
      assert.strictEqual(dupDetail.usages.length, 1);
      assert.deepStrictEqual(dupDetail.usages[0]!.target, {
        kind: "question-answer",
        turnItemId: "ti-qa-dup" as never,
        questionId: "q1",
        attachmentId: "qaDup" as never,
      });

      // fallbackAttachmentId resolves promoted group when querying with stale id: key
      yield* write("qaDup2", "qa-dup-unique-bytes");
      yield* message("m-dup-promote", "t", [file("qaDup2", 19, "dup-qa.bin")]);
      const promoted = yield* library.getUsages({
        groupKey: "id:qaDup",
        fallbackAttachmentId: "qaDup" as never,
      });
      assert.isTrue(promoted.groupKey.startsWith("sha256:"));
      assert.strictEqual(promoted.totalUsages, 2);

      // Filtered getUsages respects includeArchived=false and enforces the 64 KiB byte cap
      yield* thread("arch", "p");
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=${at} WHERE thread_id='arch'`;
      yield* message("m-big-arch", "arch", [file("big", 9, "huge.bin")]);
      const longId = "m".repeat(2200);
      const filler = "x".repeat(230);
      for (let i = 0; i < 30; i += 1) {
        const longThreadId = `t-big-${i}-${longId.slice(0, 800)}`;
        yield* thread(longThreadId, "p", { title: `Thread ${i} ${filler}` });
        yield* message(
          `m-big-${i}-${longId}`,
          longThreadId,
          [file("big", 9, "huge.bin")],
          `Prompt ${i} ${filler}`,
          null,
          "user",
          `2026-11-03T00:00:${String(i).padStart(2, "0")}.000Z`,
        );
      }
      const budgeted = yield* library.getUsages({
        groupKey: "id:big",
        includeArchived: false,
        limit: 25,
      });
      assert.isBelow(budgeted.usages.length, 25);
      assert.isAbove(budgeted.usages.length, 0);
      assert.isFalse(budgeted.usages.some((usage) => usage.threadArchived));
      assert.isNotNull(budgeted.nextCursor);
      assert.isBelow(Buffer.byteLength(JSON.stringify(budgeted)), 64 * 1024 + 512);
      const collected = [...budgeted.usages];
      let nextCursor: string | null = budgeted.nextCursor;
      while (nextCursor !== null) {
        const nextPage: typeof budgeted = yield* library.getUsages({
          groupKey: "id:big",
          includeArchived: false,
          limit: 25,
          cursor: nextCursor,
        });
        assert.isBelow(Buffer.byteLength(JSON.stringify(nextPage)), 64 * 1024 + 512);
        collected.push(...nextPage.usages);
        nextCursor = nextPage.nextCursor;
      }
      assert.strictEqual(collected.length, 30);
    }).pipe(Effect.provide(fixture)),
);

it.effect(
  "partitions images, video, audio, and files cleanly including generic MIMEs and .ts sources",
  () =>
    Effect.gen(function* () {
      const { library, write, message } = yield* setup;
      const entries = [
        file("img-png", 10, "shot.png", "image/png", "image"),
        file("img-svg", 10, "logo.svg", "application/octet-stream"),
        file("vid-mp4", 10, "demo.mp4", "video/mp4"),
        file("vid-mov-generic", 10, "screen.mov", "application/octet-stream"),
        file("vid-webm-generic", 10, "clip.webm", "binary/octet-stream"),
        file("aud-mp3", 10, "voice.mp3", "audio/mpeg"),
        file("aud-m4a-generic", 10, "memo.m4a", "application/octet-stream"),
        file("aud-flac-generic", 10, "stem.flac", "application/unknown"),
        file("file-ts-mp2t", 10, "index.ts", "video/mp2t"),
        file("file-ts-dlna", 10, "types.ts", "video/vnd.dlna.mpeg-tts"),
        file("file-pdf", 10, "spec.pdf", "application/pdf"),
        file("file-md", 10, "README.md", "text/markdown"),
        file(
          "file-docx",
          10,
          "brief.docx",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
        file("file-zip", 10, "bundle.zip", "application/zip"),
        file("file-sqlite", 10, "state.sqlite", "application/vnd.sqlite3"),
        file("file-woff2", 10, "font.woff2", "font/woff2"),
        file("file-bin", 10, "weights.bin", "application/octet-stream"),
      ];
      for (const entry of entries) {
        yield* write(entry.id, entry.id);
      }
      yield* message("m-kinds", "t", entries, "All media kinds");

      const idsFor = (kind: "all" | "images" | "video" | "audio" | "files") =>
        library
          .list({ kind, limit: 50 })
          .pipe(Effect.map((res) => res.items.map((item) => item.attachmentId).toSorted()));

      const images = yield* idsFor("images");
      const video = yield* idsFor("video");
      const audio = yield* idsFor("audio");
      const files = yield* idsFor("files");
      const all = yield* idsFor("all");

      assert.deepStrictEqual(images, ["img-png", "img-svg"]);
      assert.deepStrictEqual(video, ["vid-mov-generic", "vid-mp4", "vid-webm-generic"]);
      assert.deepStrictEqual(audio, ["aud-flac-generic", "aud-m4a-generic", "aud-mp3"]);
      assert.deepStrictEqual(files, [
        "file-bin",
        "file-docx",
        "file-md",
        "file-pdf",
        "file-sqlite",
        "file-ts-dlna",
        "file-ts-mp2t",
        "file-woff2",
        "file-zip",
      ]);
      assert.deepStrictEqual([...images, ...video, ...audio, ...files].toSorted(), all);
    }).pipe(Effect.provide(fixture)),
);
