import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AttachmentLibraryGetUsagesResult,
  AttachmentLibraryListResult,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  RunId,
  ThreadId,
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
import * as TestClock from "effect/testing/TestClock";
import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AttachmentLibrary from "./AttachmentLibrary.ts";
import { grouped, visibleOccurrences } from "./attachmentLibraryQuery.ts";
import { toolAttachmentMetadata, upsertToolAttachments } from "./attachmentLibraryToolOutputs.ts";
import {
  FULL_REFRESH_TTL_MS,
  makeIdentityResolverWithHooks,
} from "./attachmentLibraryIdentities.ts";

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
  const toolItem = (
    id: string,
    payload: Parameters<typeof toolAttachmentMetadata>[2],
    ordinal: number,
    runId = "r",
  ) =>
    Effect.gen(function* () {
      yield* item(id, "dynamic_tool", payload, ordinal, runId);
      const metadata = toolAttachmentMetadata("t", id, payload);
      if (metadata !== null)
        yield* upsertToolAttachments(sql, { id, threadId: "t", runId, updatedAt: at }, metadata);
    });
  return {
    sql,
    library,
    fs,
    path,
    attachmentsDir,
    write,
    project,
    thread,
    message,
    run,
    item,
    toolItem,
  };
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

it.effect(
  "enforces cross-environment delegated visibility, >100 hidden tags, multi-project scope, MIME whitespace trim, filtered representatives, and <=2048 cursors",
  () =>
    Effect.gen(function* () {
      const { fs, path, attachmentsDir, sql, library, project, thread, message, write } =
        yield* setup;
      const envA = EnvironmentId.make("env-a");
      const envB = EnvironmentId.make("env-b");
      const p1 = ProjectId.make("p1");
      const p2 = ProjectId.make("p2");
      const p3 = ProjectId.make("p3");
      yield* project(p1, "Project One");
      yield* project(p2, "Project Two");
      yield* project(p3, "Project Three");

      // Multi-project scoping
      yield* thread("t-p1", p1);
      yield* thread("t-p2", p2);
      yield* thread("t-p3", p3);
      yield* write("p1-att", "p1-bytes");
      yield* write("p2-att", "p2-bytes");
      yield* write("p3-att", "p3-bytes");
      yield* message("m-p1", "t-p1", [file("p1-att", 8, "one.txt")]);
      yield* message("m-p2", "t-p2", [file("p2-att", 8, "two.txt")]);
      yield* message("m-p3", "t-p3", [file("p3-att", 8, "three.txt")]);

      const scopedTwo = yield* library.list({ projectIds: [p1, p2] });
      assert.deepStrictEqual(scopedTwo.items.map((entry) => entry.attachmentId).toSorted(), [
        "p1-att",
        "p2-att",
      ]);
      const scopedEmpty = yield* library.list({ projectIds: [] });
      assert.strictEqual(scopedEmpty.items.length, 0);
      assert.strictEqual(scopedEmpty.totalCount, 0);

      // Cross-environment delegated visibility when local env-b has NO hidden tags itself
      yield* thread("remote-delegated-hidden", p1, {
        delegatedFrom: { environmentId: envA, threadId: "remote-parent-secret" },
      });
      yield* thread("remote-delegated-visible", p1, {
        delegatedFrom: { environmentId: envA, threadId: "remote-parent-public" },
      });
      yield* thread("remote-delegated-archived", p1, {
        delegatedFrom: { environmentId: envA, threadId: "remote-parent-public" },
      });
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=${at} WHERE thread_id='remote-delegated-archived'`;
      yield* thread("local-parent", p1);
      yield* thread("local-delegated", p1, {
        delegatedFrom: { environmentId: envB, threadId: "local-parent" },
      });
      yield* write("rdh", "rdh-bytes");
      yield* write("rdv", "rdv-bytes");
      yield* write("rda", "rda-bytes");
      yield* write("ld", "ld-bytes");
      yield* message("m-rdh", "remote-delegated-hidden", [file("rdh", 9, "rdh.txt")]);
      yield* message("m-rdv", "remote-delegated-visible", [file("rdv", 9, "rdv.txt")]);
      yield* message("m-rda", "remote-delegated-archived", [file("rda", 9, "rda.txt")]);
      yield* message("m-ld", "local-delegated", [file("ld", 8, "ld.txt")]);

      const envBView = yield* library.list(
        {
          anyEnvironmentHiding: true,
          visibleDelegatedThreadIds: [ThreadId.make("remote-delegated-visible")],
          excludeThreadIds: [ThreadId.make("remote-delegated-hidden")],
        },
        { localEnvironmentId: envB, serverHiddenTags: [] },
      );
      const visibleIds = new Set(envBView.items.map((entry) => entry.attachmentId));
      assert.isFalse(visibleIds.has("rdh"));
      assert.isFalse(visibleIds.has("rda"));
      assert.isTrue(visibleIds.has("rdv"));
      assert.isTrue(visibleIds.has("ld"));

      // If marked excluded, even an otherwise-visible delegated id stays hidden.
      const excludedToo = yield* library.list(
        {
          anyEnvironmentHiding: true,
          visibleDelegatedThreadIds: [ThreadId.make("remote-delegated-visible")],
          excludeThreadIds: [ThreadId.make("remote-delegated-visible")],
        },
        { localEnvironmentId: envB, serverHiddenTags: [] },
      );
      assert.isFalse(excludedToo.items.some((entry) => entry.attachmentId === "rdv"));

      // >100 hidden tags without silent truncation (client-passed and server-injected)
      const manyTags = Array.from({ length: 120 }, (_, i) => `tag-${String(i).padStart(3, "0")}`);
      yield* thread("t-tag120", p1, { tags: ["tag-119"] });
      yield* write("tag120-att", "tag120-bytes");
      yield* message("m-tag120", "t-tag120", [file("tag120-att", 12, "tag120.txt")]);
      const clientTagsResult = yield* library.list({ hiddenTags: manyTags });
      assert.isFalse(clientTagsResult.items.some((entry) => entry.attachmentId === "tag120-att"));
      const serverTagsResult = yield* library.list(
        {},
        { localEnvironmentId: envB, serverHiddenTags: manyTags },
      );
      assert.isFalse(serverTagsResult.items.some((entry) => entry.attachmentId === "tag120-att"));

      // Filtered representative preservation for duplicate content
      const dupPayload = "shared-clip-and-notes-payload-v1";
      yield* write("dup-mov", dupPayload);
      yield* write("dup-bin", dupPayload);
      yield* message(
        "m-dup-mov",
        "t-p1",
        [file("dup-mov", dupPayload.length, "clip.mov", "video/quicktime")],
        "Earlier clip",
        null,
        "user",
        "2026-11-01T01:00:00.000Z",
      );
      yield* message(
        "m-dup-bin",
        "t-p1",
        [file("dup-bin", dupPayload.length, "notes.bin", "application/octet-stream")],
        "Later notes",
        null,
        "user",
        "2026-11-02T01:00:00.000Z",
      );
      const videoList = yield* library.list({ kind: "video" });
      const clipItem = videoList.items.find((entry) => entry.attachmentId === "dup-mov")!;
      assert.isDefined(clipItem);
      const keptRep = yield* library.getUsages({
        groupKey: clipItem.groupKey,
        fallbackAttachmentId: clipItem.attachmentId,
      });
      assert.strictEqual(keptRep.representativeAttachmentId, "dup-mov");
      assert.strictEqual(keptRep.name, "clip.mov");
      assert.strictEqual(keptRep.mimeType, "video/quicktime");

      // When clip.mov is deleted from disk, getUsages falls back to available notes.bin.
      yield* fs.remove(path.join(attachmentsDir, "dup-mov.bin"));
      const fallenBack = yield* library.getUsages({
        groupKey: clipItem.groupKey,
        fallbackAttachmentId: clipItem.attachmentId,
      });
      assert.strictEqual(fallenBack.representativeAttachmentId, "dup-bin");
      assert.strictEqual(fallenBack.name, "notes.bin");

      // Long IDs slightly under raw 1800 still exceed 2048 base64url encoded and fall back cleanly.
      const mediumThreadId = `t-cur-${"a".repeat(750)}`;
      const mediumMsgId1 = `m-cur-1-${"b".repeat(750)}`;
      const mediumMsgId2 = `m-cur-2-${"c".repeat(750)}`;
      yield* thread(mediumThreadId, p1);
      yield* write("longcur-att", "longcur-bytes");
      yield* message(
        mediumMsgId1,
        mediumThreadId,
        [file("longcur-att", 13, "longcur.txt")],
        "First",
        null,
        "user",
        "2026-11-05T00:00:02.000Z",
      );
      yield* message(
        mediumMsgId2,
        mediumThreadId,
        [file("longcur-att", 13, "longcur.txt")],
        "Second",
        null,
        "user",
        "2026-11-05T00:00:01.000Z",
      );
      const longCursorPage1 = yield* library.getUsages({
        groupKey: "id:longcur-att",
        limit: 1,
      });
      assert.isNotNull(longCursorPage1.nextCursor);
      assert.isAtMost(longCursorPage1.nextCursor!.length, 2048);
      const longCursorPage2 = yield* library.getUsages({
        groupKey: "id:longcur-att",
        limit: 1,
        cursor: longCursorPage1.nextCursor!,
      });
      assert.strictEqual(longCursorPage2.usages.length, 1);

      // Whitespace-padded MIME trims tab/newline identically in SQL classification.
      yield* write("mime-ts-tab", "mime-ts-tab-bytes");
      yield* write("mime-aud-nl", "mime-aud-nl-bytes");
      yield* message("m-mime-ws", "t-p1", [
        file("mime-ts-tab", 17, "trimmed.ts", "video/mp2t\t; codecs=abc"),
        file("mime-aud-nl", 17, "trimmed.mp3", " audio/mpeg\n; rate=44100 "),
      ]);
      const filesWs = yield* library.list({ kind: "files", limit: 50 });
      const videoWs = yield* library.list({ kind: "video", limit: 50 });
      const audioWs = yield* library.list({ kind: "audio", limit: 50 });
      assert.isTrue(filesWs.items.some((entry) => entry.attachmentId === "mime-ts-tab"));
      assert.isFalse(videoWs.items.some((entry) => entry.attachmentId === "mime-ts-tab"));
      assert.isTrue(audioWs.items.some((entry) => entry.attachmentId === "mime-aud-nl"));
    }).pipe(Effect.provide(fixture)),
);

it.effect(
  "avoids redundant per-file disk stats while warm, invalidates on directory mutation, and expires after TTL",
  () => {
    const observedIds: string[] = [];
    const warmLayer = SqlitePersistence.layerMemory.pipe(
      Layer.provideMerge(ServerConfig.layerTest("/workspace", { prefix: "t3-attachment-warm-" })),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(TestClock.layer()),
    );
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const resolver = yield* makeIdentityResolverWithHooks({
        onObserveFile: (id) => {
          observedIds.push(id);
        },
      });

      yield* fs.writeFile(path.join(attachmentsDir, "warm-a.bin"), Buffer.from("warm-a"));
      yield* fs.writeFile(path.join(attachmentsDir, "warm-b.bin"), Buffer.from("warm-b"));
      yield* sql`INSERT INTO projection_projects
        (project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES ('p','Proj','/work','[]',${at},${at})`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json,fork_run_ids_json)
        VALUES ('t','p','Thread','replay','full-access','default',${at},${at},'{}',NULL)`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('m-warm','t',NULL,'user',0,${at},${at},${json({
          text: "Warm test",
          attachments: [file("warm-a", 6, "warm-a.bin"), file("warm-b", 6, "warm-b.bin")],
        })})`;

      // Cold refresh observes both files (including hash verification passes), then settles.
      yield* resolver.refreshLibrary();
      assert.deepStrictEqual([...new Set(observedIds)].toSorted(), ["warm-a", "warm-b"]);

      // Warm repeated refreshes perform zero per-file observations.
      observedIds.length = 0;
      yield* resolver.refreshLibrary();
      yield* resolver.refreshLibrary();
      assert.strictEqual(observedIds.length, 0);

      // Removing a file updates attachmentsDir stamp and immediately invalidates.
      yield* fs.remove(path.join(attachmentsDir, "warm-b.bin"));
      yield* resolver.refreshLibrary();
      assert.isAbove(observedIds.length, 0);
      const rowsAfterRemove = yield* sql<{ attachment_id: string; state: string }>`
        SELECT attachment_id, state FROM orchestration_v2_attachment_identities ORDER BY attachment_id`;
      assert.deepStrictEqual(rowsAfterRemove, [
        { attachment_id: "warm-a", state: "verified" },
        { attachment_id: "warm-b", state: "missing" },
      ]);

      // Warm again until TTL expires, then re-verifies on next call.
      observedIds.length = 0;
      yield* resolver.refreshLibrary();
      assert.strictEqual(observedIds.length, 0);

      yield* TestClock.adjust(FULL_REFRESH_TTL_MS);
      yield* resolver.refreshLibrary();
      assert.isAbove(observedIds.length, 0);
    }).pipe(Effect.provide(warmLayer));
  },
);

it.effect("separates agent assets from uploads and applies the same visibility to usages", () =>
  Effect.gen(function* () {
    const { library, sql, message, toolItem, thread, write } = yield* setup;
    yield* message("upload", "t", [file("upload")]);
    yield* message("reply", "t", [file("assistant")], "", null, "assistant");
    yield* message("sent", "t", [file("agent-sent")]);
    yield* sql`UPDATE orchestration_v2_projection_messages
      SET payload_json = json_set(payload_json, '$.createdBy', 'agent') WHERE message_id = 'sent'`;
    yield* toolItem(
      "shot",
      {
        toolName: "browser.take_screenshot",
        output: {
          type: "image",
          mimeType: "image/png",
          data: "YWJj",
        },
      },
      1,
    );

    const recordingId = "t-00000000-0000-4000-8000-000000000001-webm";
    yield* toolItem(
      "recording",
      { toolName: "t3-code.preview_recording_stop", output: { id: recordingId } },
      2,
    );
    yield* write(recordingId, "video-file", ".webm");

    assert.deepStrictEqual(
      (yield* library.list({})).items.map((entry) => entry.attachmentId),
      ["upload"],
    );
    const results = yield* library.list({ source: "agent" });
    assert.strictEqual(results.totalCount, 4);
    assert.deepStrictEqual(
      (yield* library.list({ source: "agent", query: "take_SCREENSHOT" })).items.map(
        (entry) => entry.toolOutput?.turnItemId,
      ),
      [TurnItemId.make("shot")],
    );
    assert.deepInclude((yield* library.list({ source: "agent", kind: "video" })).items[0], {
      attachmentId: recordingId,
      sizeBytes: 10,
      mimeType: "video/webm",
      fileAvailable: true,
    });
    const firstPage = yield* library.list({ source: "agent", limit: 1 });
    assert.strictEqual(
      (yield* library.list({ cursor: firstPage.nextCursor! }).pipe(Effect.flip))._tag,
      "AttachmentLibraryInvalidCursorError",
    );
    assert.strictEqual(
      (yield* library.list({ source: "agent", excludeThreadIds: [ThreadId.make("t")] })).totalCount,
      0,
    );
    assert.strictEqual((yield* library.list({ source: "agent", projectIds: [] })).totalCount, 0);
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = 't'`;
    assert.strictEqual(
      (yield* library.list({ source: "agent", includeArchived: false })).totalCount,
      0,
    );
    assert.isTrue(isList(results));
    const shot = (yield* library.list({ source: "agent", kind: "images" })).items[0]!;
    const usages = yield* library.getUsages({ source: "agent", groupKey: shot.groupKey });
    assert.isTrue(isDetail(usages));
    assert.deepStrictEqual(usages.usages[0]?.target, {
      kind: "tool-output",
      turnItemId: TurnItemId.make("shot"),
      work: { sourceThreadId: ThreadId.make("t"), runId: RunId.make("r"), ordinal: 1 },
    });
    assert.deepInclude(usages.toolOutput, {
      kind: "image",
      toolName: "browser.take_screenshot",
      index: 0,
    });

    yield* thread("hidden-parent", "p", { tags: ["private"] });
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.delegatedFrom.threadId', 'hidden-parent')
      WHERE thread_id = 't'`;
    const hidden = { source: "agent" as const, hiddenTags: ["private"] };
    assert.strictEqual((yield* library.list(hidden)).totalCount, 0);
    assert.strictEqual(
      (yield* library.getUsages({ ...hidden, groupKey: shot.groupKey }).pipe(Effect.flip))._tag,
      "AttachmentLibraryGroupNotFoundError",
    );
  }).pipe(Effect.provide(fixture)),
);

it.effect("looks up agent attachment occurrences by source thread", () =>
  Effect.gen(function* () {
    const { sql, project, thread, message, toolItem } = yield* setup;
    yield* project("other", "Other project");
    yield* thread("other", "other");
    yield* message("elsewhere", "other", [file("other")], "", null, "assistant");
    yield* message("in-scope", "t", [file("target")], "", null, "assistant");
    yield* toolItem(
      "plan-shot",
      {
        toolName: "get_screenshot",
        output: {
          type: "image",
          mimeType: "image/png",
          data: "YWJj",
        },
      },
      1,
    );

    const plan = yield* sql<{ detail: string }>`
      EXPLAIN QUERY PLAN ${visibleOccurrences(sql, { source: "agent", projectId: ProjectId.make("p") })}
      ${grouped(sql, sql`1`)} SELECT * FROM groups`;
    const lookups = plan
      .map(({ detail }) => detail)
      .filter((detail) =>
        /occurrences|ma_thread|ta_thread|projection_tool_attachments|SCAN a|SEARCH a|BLOOM FILTER ON a/.test(
          detail,
        ),
      );
    assert.isTrue(
      lookups.some((detail) => detail.startsWith("SEARCH a USING INDEX ma_thread (thread_id=?)")),
      lookups.join("\n"),
    );
    assert.isTrue(
      lookups.some((detail) => detail.includes("ta_thread (thread_id=?)")),
      lookups.join("\n"),
    );
  }).pipe(Effect.provide(fixture)),
);

it.effect("keeps tool occurrences in the saved fork run set up to the cutoff", () =>
  Effect.gen(function* () {
    const { library, sql, thread, run, toolItem } = yield* setup;
    yield* run("included", "t", 1);
    yield* run("excluded", "t", 2);
    yield* run("cutoff", "t", 3);
    yield* run("after-cutoff", "t", 4);
    yield* thread("fork", "p", { forkedFrom: { type: "run", threadId: "t", runId: "cutoff" } }, [
      "included",
      "cutoff",
      "after-cutoff",
    ]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at} WHERE thread_id = 't'`;
    for (const id of ["included", "excluded", "cutoff", "after-cutoff"]) {
      yield* toolItem(
        id,
        {
          toolName: "get_screenshot",
          output: { type: "image", mimeType: "image/png", data: "YWJj" },
        },
        1,
        id,
      );
    }
    const list = yield* library.list({ source: "agent" });
    assert.deepStrictEqual(list.items.map((entry) => entry.toolOutput?.turnItemId).toSorted(), [
      TurnItemId.make("cutoff"),
      TurnItemId.make("included"),
    ]);
    const detail = yield* library.getUsages({ source: "agent", groupKey: list.items[0]!.groupKey });
    assert.deepInclude(detail.usages[0], {
      displayThreadId: ThreadId.make("fork"),
      sourceThreadId: ThreadId.make("t"),
      inherited: true,
    });
  }).pipe(Effect.provide(fixture)),
);

it.effect("refreshes tool files only on revision, directory change or TTL", () =>
  Effect.gen(function* () {
    const { sql, write, fs, path, attachmentsDir, toolItem } = yield* setup;
    const observed: string[] = [];
    const resolver = yield* makeIdentityResolverWithHooks({
      onObserveFile: (id) => observed.push(id),
    });
    const id = "t-00000000-0000-4000-8000-000000000001-webm";
    const second = "t-00000000-0000-4000-8000-000000000002-webm";
    const record = (itemId: string, id: string, ordinal: number) =>
      toolItem(itemId, { toolName: "t3-code.preview_recording_stop", output: { id } }, ordinal);
    yield* write(id, "video-one", ".webm");
    yield* write(second, "video-two", ".webm");
    yield* record("first", id, 1);
    yield* resolver.refreshLibrary();
    yield* resolver.refreshLibrary({ includeToolFiles: true });
    assert.deepStrictEqual(observed.splice(0), [id]);

    yield* resolver.refreshLibrary({ includeToolFiles: true });
    yield* resolver.refreshLibrary({ includeToolFiles: true, onlyUncached: true });
    assert.deepStrictEqual(observed.splice(0), []);

    yield* record("second", second, 2);
    yield* resolver.refreshLibrary({ includeToolFiles: true, onlyUncached: true });
    assert.deepStrictEqual(observed.splice(0), [second]);

    yield* fs.remove(path.join(attachmentsDir, second + ".webm"));
    yield* resolver.refreshLibrary({ includeToolFiles: true });
    assert.deepStrictEqual(observed.splice(0).toSorted(), [id, second]);

    yield* TestClock.adjust(FULL_REFRESH_TTL_MS);
    yield* resolver.refreshLibrary({ includeToolFiles: true });
    assert.deepStrictEqual(observed.toSorted(), [id, second]);

    yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'first'`;
    assert.deepStrictEqual(
      yield* sql`
      SELECT attachment_id FROM orchestration_v2_attachment_identities WHERE attachment_id = ${id}`,
      [],
    );
  }).pipe(Effect.provide(fixture)),
);

it.effect("invalidates agent pages on message actor and tool run changes", () =>
  Effect.gen(function* () {
    const { sql, library, message, run, toolItem } = yield* setup;
    const revision = sql<{
      projection_revision: number;
    }>`SELECT projection_revision FROM attachment_library_revision`;
    yield* message("sent", "t", [file("sent")]);
    const [beforeActor] = yield* revision;
    yield* sql`UPDATE orchestration_v2_projection_messages
      SET payload_json = json_set(payload_json, '$.createdBy', 'agent') WHERE message_id = 'sent'`;
    assert.isAbove((yield* revision)[0]!.projection_revision, beforeActor!.projection_revision);
    assert.strictEqual((yield* library.list({ source: "agent" })).totalCount, 1);
    yield* toolItem(
      "shot",
      {
        toolName: "get_screenshot",
        output: {
          type: "image",
          mimeType: "image/png",
          data: "YWJj",
        },
      },
      1,
    );
    let [beforeRun] = yield* revision;
    yield* run("r", "t", 1);
    assert.strictEqual(
      (yield* revision)[0]!.projection_revision,
      beforeRun!.projection_revision + 1,
    );

    const firstPage = yield* library.list({ source: "agent", limit: 1 });
    [beforeRun] = yield* revision;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = 'r'`;
    assert.strictEqual(
      (yield* revision)[0]!.projection_revision,
      beforeRun!.projection_revision + 1,
    );
    assert.strictEqual((yield* library.list({ source: "agent" })).totalCount, 1);
    assert.strictEqual(
      (yield* library.list({ source: "agent", cursor: firstPage.nextCursor! }).pipe(Effect.flip))
        ._tag,
      "AttachmentLibraryCursorExpiredError",
    );

    [beforeRun] = yield* revision;
    yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'r'`;
    assert.strictEqual(
      (yield* revision)[0]!.projection_revision,
      beforeRun!.projection_revision + 1,
    );
    assert.strictEqual((yield* library.list({ source: "agent" })).totalCount, 2);
  }).pipe(Effect.provide(fixture)),
);
