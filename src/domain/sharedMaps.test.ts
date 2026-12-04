import assert from "node:assert/strict";
import { test } from "node:test";
import { FirestoreError, type FirestoreDoc } from "../firestore/restClient.js";
import { getSharedHeaderOrNull, listSharedMaps } from "./sharedMaps.js";

const ref = (userId: string, headerId: string): FirestoreDoc => ({ id: headerId, data: { userId, headerId }, updateTime: "t" });
const session = { uid: "me", email: "me@example.com" };

/** path → 結果（FirestoreDoc・null・投げる Error）の偽クライアント。 */
function fake(table: Record<string, FirestoreDoc | null | Error>) {
  return {
    async getDocument(path: string) {
      const v = table[path];
      if (v instanceof Error) throw v;
      return v ?? null;
    },
  };
}
const header = (title: string, extra: Record<string, unknown> = {}): FirestoreDoc => ({
  id: "h",
  data: { title, isTodo: false, editors: [], viewers: [], ...extra },
  updateTime: "t",
});
const denied = new FirestoreError("Missing or insufficient permissions.", 403);

test("読めない ref（403・404）が混ざっても、ほかの共有マップは返る", async () => {
  const client = fake({
    "users/a/headers/ok": header("生きている", { viewers: ["me@example.com"] }),
    "users/a/headers/gone": denied,
    "users/b/headers/nf": new FirestoreError("not found", 404),
    "users/a": { id: "a", data: { email: "a@example.com" }, updateTime: "t" },
  });
  const maps = await listSharedMaps(client, [ref("a", "gone"), ref("a", "ok"), ref("b", "nf")], session);
  assert.deepEqual(maps, [
    { id: "ok", title: "生きている", isTodo: false, shared: true, role: "viewer", ownerEmail: "a@example.com" },
  ]);
});

test("壊れた ref（userId・headerId が無い）は飛ばす", async () => {
  const bad: FirestoreDoc = { id: "x", data: {}, updateTime: "t" };
  assert.deepEqual(await listSharedMaps(fake({}), [bad], session), []);
});

test("認証切れ（401）・サーバーエラー・ネットワークの失敗は投げる", async () => {
  for (const err of [new FirestoreError("unauthenticated", 401), new FirestoreError("boom", 500), new TypeError("fetch failed")]) {
    const client = fake({ "users/a/headers/h": err });
    await assert.rejects(() => listSharedMaps(client, [ref("a", "h")], session), (e) => e === err);
  }
});

test("getSharedHeaderOrNull: 403・404 は null、ほかは投げる", async () => {
  assert.equal(await getSharedHeaderOrNull(fake({ p: denied }), "p"), null);
  assert.equal(await getSharedHeaderOrNull(fake({ p: new FirestoreError("nf", 404) }), "p"), null);
  await assert.rejects(() => getSharedHeaderOrNull(fake({ p: new FirestoreError("x", 503) }), "p"));
});
