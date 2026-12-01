import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("backfills settled tool assets and keeps projection revisions current", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 122 });
    const at = "2026-11-01T00:00:00.000Z";
    const image = { type: "image", mimeType: "image/png", data: "YWJj" };
    const put = (
      id: string,
      toolName: string,
      status = "completed",
      output: unknown = image,
      viewedImagePath?: string,
    ) =>
      sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${id}, 'thread', NULL, 1, 'dynamic_tool', ${status}, ${at},
          ${JSON.stringify({ toolName, output, viewedImagePath })})`;
    yield* put("screenshot", "browser.take_screenshot", "completed", [
      { type: "image", mimeType: "image/png" },
      { type: "image", mimeType: "image/svg+xml", data: "YWJj" },
      image,
    ]);
    yield* put("read", "Read");
    yield* put("viewed", "custom", "completed", image, "/workspace/existing.png");
    yield* put("mcp-read", "mcp__filesystem__read_media_file");
    yield* put("read-image", "read_image");
    yield* put("multi-read", "Gemini/read_many_files");
    for (const name of [
      "get_screenshot",
      "browser_take_screenshot",
      "preview_snapshot",
      "html_preview",
      "paper.export",
    ]) {
      yield* put(name, name);
    }
    yield* put("pending", "browser.take_screenshot", "in_progress");
    yield* put("text", "shell", "completed", { type: "text", text: "hello" });
    const html = "thread-00000000-0000-4000-8000-000000000001-html";
    const mcp = "thread-00000000-0000-4000-8000-000000000002-html";
    const recording = "thread-00000000-0000-4000-8000-000000000003-mp4";
    yield* put("html", "mcp__t3_code__html_render", "completed", {
      htmlRender: { attachmentId: html, title: "Report", height: 420 },
    });
    yield* put("mcp", "mcp__docs__chart", "completed", {
      t3McpApp: {
        attachmentId: mcp,
        server: "docs",
        tool: "chart",
        resourceUri: "ui://docs/chart",
      },
    });
    yield* put("recording", "t3-code.preview_recording_stop", "completed", { id: recording });
    yield* put("foreign", "t3-code.preview_recording_stop", "completed", {
      id: recording.replace("thread", "different-thread"),
    });
    assert.deepStrictEqual(yield* runMigrations(), [
      [123, "MessageAttachmentOccurrences"],
      [124, "AgentAttachmentOccurrences"],
    ]);
    assert.deepStrictEqual(yield* runMigrations(), []);

    assert.deepStrictEqual(
      yield* sql`
      SELECT name FROM pragma_table_info('orchestration_v2_projection_turn_items') WHERE name = 'gallery_outputs_json'
    `,
      [],
    );
    const rows = sql`SELECT turn_item_id, mime_type, slot FROM orchestration_v2_projection_tool_attachments
      ORDER BY turn_item_id, slot`;
    const revision = sql<{ revision: number }>`SELECT revision FROM attachment_library_revision`;
    const files = [
      { turn_item_id: "html", mime_type: "text/html", slot: -1 },
      { turn_item_id: "mcp", mime_type: "text/html", slot: -1 },
      { turn_item_id: "recording", mime_type: "video/mp4", slot: -1 },
    ];
    const screenshots = [
      "browser_take_screenshot",
      "get_screenshot",
      "html_preview",
      "paper.export",
      "preview_snapshot",
    ].map((id) => ({ turn_item_id: id, mime_type: "image/png", slot: 0 }));
    const assets = [...files, ...screenshots].sort((a, b) =>
      a.turn_item_id.localeCompare(b.turn_item_id),
    );
    assert.deepStrictEqual(yield* rows, [
      ...assets,
      { turn_item_id: "screenshot", mime_type: "image/png", slot: 1 },
    ]);
    assert.strictEqual(
      (yield* sql<{ inline_work_output: number }>`
      SELECT inline_work_output FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'screenshot'
    `)[0]?.inline_work_output,
      0,
    );
    const [before] = yield* revision;
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET updated_at = 'later' WHERE turn_item_id = 'pending'`;
    assert.deepStrictEqual(yield* revision, [before!]);
    yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'screenshot'`;
    assert.deepStrictEqual(yield* rows, assets);
    assert.isAbove((yield* revision)[0]!.revision, before!.revision);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
