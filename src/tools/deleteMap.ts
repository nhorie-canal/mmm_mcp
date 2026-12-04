import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getContext } from "../mcpContext.js";
import { resolveMap } from "../domain/mapResolver.js";
import { deleteMapFlow } from "../domain/mapDeletion.js";

export function registerDeleteMap(server: McpServer): void {
  server.tool(
    "delete_map",
    "自分が作ったマップを、中身（要素・MD文書）ごと丸ごと削除する。共有されてきたマップ(role が editor・viewer)は削除できない。" +
      "削除は取り返しがつかない(アプリの[元に戻す]は使えない)ため、まずconfirmedを省略(またはfalse)で呼び、" +
      "返ってくるマップ名・要素数・文書数・共有相手の人数をユーザーに提示して明示的な同意を得てから、" +
      "confirmed: trueで呼び直すこと。共有相手の一覧からも消える。",
    {
      mapId: z.string().describe("list_mapsで得たマップのID"),
      confirmed: z
        .boolean()
        .optional()
        .describe("true以外(省略時false)は削除対象の確認情報だけを返し、実際には削除しない"),
    },
    async ({ mapId, confirmed }) => {
      const { client, session } = getContext();
      const map = await resolveMap(client, session, mapId);
      const { deleted, summary } = await deleteMapFlow(
        client,
        session,
        { headerId: map.headerId, ownerUid: map.ownerUid, title: map.header.title },
        confirmed === true
      );
      const body = deleted
        ? {
            deleted: true,
            title: summary.title,
            deletedElementCount: summary.elementCount,
            deletedDocumentCount: summary.documentCount,
          }
        : {
            confirmationRequired: true,
            message:
              "マップの削除は取り返しがつきません(アプリの[元に戻す]も使えません)。以下の内容をユーザーに提示して" +
              "明示的な同意を得てから、confirmed: trueで呼び直してください。",
            title: summary.title,
            elementCount: summary.elementCount,
            documentCount: summary.documentCount,
            sharedWithCount: summary.shareCount,
          };
      return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
    }
  );
}
