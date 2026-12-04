import type { FirestoreDoc, FirestoreWrite } from "../firestore/restClient.js";
import { elementTreeOf, levelsSnapshotFromDocs } from "./levelsOps.js";
import type { ElementNode } from "./levels.js";

/** delete_map が使うクライアントの部分（テストでは必要なメソッドだけの偽物を渡す）。 */
export interface MapDeletionClient {
  getDocument(path: string): Promise<FirestoreDoc | null>;
  listDocuments(collectionPath: string): Promise<FirestoreDoc[]>;
  findUidByEmail(email: string): Promise<string | null>;
  commitWrites(writes: FirestoreWrite[]): Promise<void>;
}

export class NotMapOwnerError extends Error {
  constructor(title: string) {
    super(`「${title}」は他のユーザーから共有されたマップなので削除できません。削除できるのは自分が作ったマップだけです。`);
    this.name = "NotMapOwnerError";
  }
}

/** header に書かれた共有相手のメールアドレス。editors・viewers と旧 shares をまとめる（アプリの delete() と同じ）。 */
export function shareEmailsOf(headerData: Record<string, unknown>): string[] {
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);
  return [...new Set([...list(headerData.editors), ...list(headerData.viewers), ...list(headerData.shares)])];
}

function countNodes(nodes: ElementNode[]): number {
  return nodes.reduce((n, node) => n + 1 + countNodes(node.children), 0);
}

/** 消す順に並べた書き込みの組。header は最後。 */
export interface MapDeletionPlan {
  /** ① 共有相手の refs → ② levels → ③ documents → ④ header。各組は順に commit する */
  steps: FirestoreWrite[][];
}

/**
 * アプリの header_list_model.dart の delete() と同じ順序で、消す対象を組み立てる（Firestore に触れない）。
 * 共有相手の refs は header より先に消す（先に header を消すと、ルール上 refs を消せず迷子が残る）。
 * 同じドキュメントを1組の中で2回は書かない。
 */
export function buildMapDeletionPlan(args: {
  ownerUid: string;
  headerId: string;
  shareUids: string[];
  levelDocIds: string[];
  documentIds: string[];
}): MapDeletionPlan {
  const headerPath = `users/${args.ownerUid}/headers/${args.headerId}`;
  const del = (path: string): FirestoreWrite => ({ path, delete: true });
  const uids = [...new Set(args.shareUids)].filter((u) => u !== args.ownerUid);
  return {
    steps: [
      uids.map((uid) => del(`users/${uid}/refs/${args.headerId}`)),
      [...new Set(args.levelDocIds)].map((id) => del(`${headerPath}/levels/${id}`)),
      [...new Set(args.documentIds)].map((id) => del(`${headerPath}/documents/${id}`)),
      [del(headerPath)],
    ],
  };
}

export interface MapDeletionSummary {
  title: string;
  elementCount: number;
  documentCount: number;
  shareCount: number;
}

/**
 * マップを消す。confirmed が true でなければ何も書かず、確認用の件数だけを返す。
 * 自分が持ち主のマップだけを対象にする。
 */
export async function deleteMapFlow(
  client: MapDeletionClient,
  session: { uid: string },
  map: { headerId: string; ownerUid: string; title: string },
  confirmed: boolean
): Promise<{ deleted: boolean; summary: MapDeletionSummary }> {
  if (map.ownerUid !== session.uid) throw new NotMapOwnerError(map.title);
  const headerPath = `users/${session.uid}/headers/${map.headerId}`;
  const headerDoc = await client.getDocument(headerPath);
  const shareEmails = headerDoc ? shareEmailsOf(headerDoc.data) : [];
  const levelDocs = await client.listDocuments(`${headerPath}/levels`);
  const documents = await client.listDocuments(`${headerPath}/documents`);
  const summary: MapDeletionSummary = {
    title: map.title,
    elementCount: countNodes(elementTreeOf(levelsSnapshotFromDocs(levelDocs))),
    documentCount: documents.length,
    shareCount: shareEmails.length,
  };
  if (!confirmed) return { deleted: false, summary };

  const shareUids: string[] = [];
  for (const email of shareEmails) {
    const uid = await client.findUidByEmail(email);
    if (uid) shareUids.push(uid);
  }
  const plan = buildMapDeletionPlan({
    ownerUid: session.uid,
    headerId: map.headerId,
    shareUids,
    levelDocIds: levelDocs.map((d) => d.id),
    documentIds: documents.map((d) => d.id),
  });
  for (const step of plan.steps) await client.commitWrites(step);
  return { deleted: true, summary };
}
