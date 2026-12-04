import assert from "node:assert/strict";
import { test } from "node:test";
import type { FirestoreDoc, FirestoreWrite } from "../firestore/restClient.js";
import { buildMapDeletionPlan, deleteMapFlow, NotMapOwnerError, shareEmailsOf, type MapDeletionClient } from "./mapDeletion.js";

const doc = (id: string, data: Record<string, unknown> = {}): FirestoreDoc => ({ id, data, updateTime: "t" });
const entry = (id: string) => ({ id, detail: id, done: false });

function fakeClient(opts: { header: Record<string, unknown>; emails?: Record<string, string> }) {
  const commits: FirestoreWrite[][] = [];
  const client: MapDeletionClient = {
    async getDocument() {
      return doc("h", opts.header);
    },
    async listDocuments(path) {
      if (path.endsWith("/levels")) {
        return [doc("root", { children: [entry("a"), entry("b")] }), doc("a", { children: [entry("c")] })];
      }
      return [doc("d1"), doc("d2")];
    },
    async findUidByEmail(email) {
      return opts.emails?.[email] ?? null;
    },
    async commitWrites(writes) {
      commits.push(writes);
    },
  };
  return { client, commits };
}

test("shareEmailsOf: editors・viewers・旧 shares をまとめ、重複を除く", () => {
  assert.deepEqual(
    shareEmailsOf({ editors: ["a@x"], viewers: ["b@x", "a@x"], shares: ["c@x"] }).sort(),
    ["a@x", "b@x", "c@x"]
  );
  assert.deepEqual(shareEmailsOf({}), []);
});

test("buildMapDeletionPlan: 共有相手の refs → levels → documents → header の順。header が最後", () => {
  const plan = buildMapDeletionPlan({ ownerUid: "me", headerId: "h", shareUids: ["u1", "u2", "u1"], levelDocIds: ["root", "a"], documentIds: ["d1"] });
  assert.deepEqual(plan.steps, [
    [{ path: "users/u1/refs/h", delete: true }, { path: "users/u2/refs/h", delete: true }],
    [{ path: "users/me/headers/h/levels/root", delete: true }, { path: "users/me/headers/h/levels/a", delete: true }],
    [{ path: "users/me/headers/h/documents/d1", delete: true }],
    [{ path: "users/me/headers/h", delete: true }],
  ]);
});

test("確認なし（confirmed が false）では何も書かず、件数だけ返す", async () => {
  const { client, commits } = fakeClient({ header: { editors: ["e@x"], viewers: ["v@x"] } });
  const r = await deleteMapFlow(client, { uid: "me" }, { headerId: "h", ownerUid: "me", title: "T" }, false);
  assert.equal(r.deleted, false);
  assert.deepEqual(r.summary, { title: "T", elementCount: 3, documentCount: 2, shareCount: 2 });
  assert.deepEqual(commits, []);
});

test("確認ありでは、旧 shares の相手も含めて refs を先に消し、header を最後に消す", async () => {
  const { client, commits } = fakeClient({
    header: { editors: ["e@x"], shares: ["old@x"], viewers: ["nobody@x"] },
    emails: { "e@x": "ue", "old@x": "uold" },
  });
  const r = await deleteMapFlow(client, { uid: "me" }, { headerId: "h", ownerUid: "me", title: "T" }, true);
  assert.equal(r.deleted, true);
  assert.deepEqual(commits.map((c) => c.map((w) => w.path)), [
    ["users/ue/refs/h", "users/uold/refs/h"], // uid が引けない相手は飛ばす
    ["users/me/headers/h/levels/root", "users/me/headers/h/levels/a"],
    ["users/me/headers/h/documents/d1", "users/me/headers/h/documents/d2"],
    ["users/me/headers/h"],
  ]);
  assert.ok(commits.every((c) => c.every((w) => w.delete === true)));
});

test("共有されたマップ（持ち主が自分でない）は、確認の有無にかかわらず何も書かず拒否する", async () => {
  for (const confirmed of [false, true]) {
    const { client, commits } = fakeClient({ header: {} });
    await assert.rejects(
      () => deleteMapFlow(client, { uid: "me" }, { headerId: "h", ownerUid: "other", title: "T" }, confirmed),
      NotMapOwnerError
    );
    assert.deepEqual(commits, []);
  }
});

test("共有相手の uid を引くときのエラーは、何かを消す前に投げる", async () => {
  const { client, commits } = fakeClient({ header: { editors: ["e@x"] } });
  client.findUidByEmail = async () => {
    throw new Error("network");
  };
  await assert.rejects(() => deleteMapFlow(client, { uid: "me" }, { headerId: "h", ownerUid: "me", title: "T" }, true), /network/);
  assert.deepEqual(commits, []);
});
