import { FirestoreError, type FirestoreDoc } from "../firestore/restClient.js";
import { canEditHeader, headerFromFirestore } from "./header.js";

/** この関数が使うクライアントの部分（テストでは必要なメソッドだけの偽物を渡す）。 */
export interface DocGetter {
  getDocument(path: string): Promise<FirestoreDoc | null>;
}

/**
 * 共有されたマップの header を読む。共有元で削除されたマップを指す ref は、ルールが
 * 存在しない header の読み取りを拒否する（403 PERMISSION_DENIED）ので、403・404 は「読めない」として
 * null を返す。認証切れ（401）・ネットワーク・そのほかのエラーは投げる。ref は消さない。
 */
export async function getSharedHeaderOrNull(client: DocGetter, path: string): Promise<FirestoreDoc | null> {
  try {
    return await client.getDocument(path);
  } catch (e) {
    if (e instanceof FirestoreError && (e.status === 403 || e.status === 404)) return null;
    throw e;
  }
}

export interface SharedMapEntry {
  id: string;
  title: string;
  isTodo: boolean;
  shared: true;
  role: "editor" | "viewer";
  ownerEmail: string | null;
}

/** refs（自分に共有されたマップへのポインタ）から、読めるマップだけを一覧にする。 */
export async function listSharedMaps(
  client: DocGetter,
  refs: FirestoreDoc[],
  session: { uid: string; email: string | null }
): Promise<SharedMapEntry[]> {
  const entries = await Promise.all(
    refs.map(async (ref): Promise<SharedMapEntry | null> => {
      const ownerUid = ref.data.userId;
      const headerId = ref.data.headerId;
      if (typeof ownerUid !== "string" || typeof headerId !== "string") return null; // 壊れた refs は無視する
      const doc = await getSharedHeaderOrNull(client, `users/${ownerUid}/headers/${headerId}`);
      if (!doc) return null; // 共有元で削除済み（読めない）
      const header = headerFromFirestore(headerId, ownerUid, doc.data);
      const ownerDoc = await client.getDocument(`users/${ownerUid}`);
      return {
        id: header.id,
        title: header.title,
        isTodo: header.isTodo,
        shared: true,
        role: canEditHeader(header, session.uid, session.email) ? "editor" : "viewer",
        ownerEmail: (ownerDoc?.data.email as string | undefined) ?? null,
      };
    })
  );
  return entries.filter((m): m is SharedMapEntry => m !== null);
}
