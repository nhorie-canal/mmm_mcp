import type { UserSession } from "../auth/session.js";
import { FIREBASE_PROJECT_ID } from "../firebaseConfig.js";
import {
  decodeFields,
  encodeFields,
  encodeValue,
  lastPathSegment,
  type FirestoreValue,
} from "./valueCodec.js";

// MMM_FIRESTORE_EMULATOR_HOST があるときだけエミュレータへ向ける（リモート版 MCP の検証用）。
// 一般的な FIRESTORE_EMULATOR_HOST は読まない: 開発者のシェルに残ったその変数のせいで、本番の ID トークンを
// 平文でエミュレータへ送ってしまわないように。
// リモート版の入口（mcp-remote）だけが、検証のときにこの名前を設定する。呼ぶたびに読む。
function baseUrl(): string {
  const emulator = process.env.MMM_FIRESTORE_EMULATOR_HOST;
  const origin = emulator ? `http://${emulator}` : "https://firestore.googleapis.com";
  return `${origin}/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;
}

export interface FirestoreDoc {
  id: string;
  data: Record<string, unknown>;
  /**
   * ドキュメントの最終更新時刻(Firestoreのメタデータ)。楽観的ロックの
   * ために読み取り時に保持しておき、書き込み時に[FirestoreWrite.requireUpdateTime]
   * として渡すと、読み取り後に他から変更されていないかをコミット時に検証できる。
   */
  updateTime?: string;
}

export class FirestoreError extends Error {
  constructor(message: string, public readonly status: number, public readonly raw?: unknown) {
    super(message);
    this.name = "FirestoreError";
  }
}

function encodePath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** レスポンスがJSONでない(障害時のHTMLエラーページ等)場合でも例外にせず読む。 */
async function parseJsonResponse(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { error: { message: text || `HTTP ${res.status}` } };
  }
}

/** Firestoreの1コミット(:commit)に含められる書き込み件数の上限(500)より余裕を持たせた値。 */
const COMMIT_CHUNK_SIZE = 400;

/** 書き込み系ツールで使う、1件分の更新指示。 */
export interface FirestoreWrite {
  /** ドキュメントの完全パス(例: "users/uid/headers/hid/levels/root")。 */
  path: string;
  /** このフィールドだけを部分更新する。delete/arrayUnionが指定されているときは無視される。 */
  fields?: Record<string, unknown>;
  /** trueならこのドキュメントを削除する(fields/arrayUnionは無視)。 */
  delete?: boolean;
  /**
   * levels移行: 既存ドキュメントの配列フィールドの末尾に、読み取りを介さず
   * 追記する(Firestoreネイティブのarray-union transform)。ドキュメントが
   * 存在しないと失敗するため、既存が確実にある場合にのみ使うこと
   * (無ければfieldsで新規作成する側を使う)。
   */
  arrayUnion?: { field: string; values: unknown[] };
  /**
   * 楽観的ロック。指定すると、コミット時点のドキュメントの実際のupdateTimeが
   * この値と一致する場合のみ書き込みが適用される(Firestoreの
   * currentDocument前提条件)。一致しなければコミット全体が
   * FAILED_PRECONDITION(400)で失敗する。read-modify-writeの競合を
   * 検出するために、読み取り時に得た[FirestoreDoc.updateTime]を渡すこと。
   * [runOptimistic]と組み合わせて使う。
   */
  requireUpdateTime?: string;
  /**
   * trueならドキュメントがまだ存在しない場合だけ書き込む(currentDocument.exists=false)。
   * 読み取り時に無かったドキュメントを新規作成するときに使い、その間に他から
   * 作られていればFAILED_PRECONDITIONで失敗させる。[requireUpdateTime]と同時には使わない。
   */
  requireMissing?: boolean;
  /**
   * trueならドキュメントが既に存在する場合だけ書き込む(currentDocument.exists=true)。
   * 付随して書く別ドキュメント(header の要約など)が、消えたマップに抜け殻を作らないため。
   * 無ければコミット全体が失敗する。[requireUpdateTime]・[requireMissing]と同時には使わない。
   */
  requireExists?: boolean;
}

export class FirestoreRestClient {
  constructor(private session: UserSession) {}

  /**
   * [runOptimistic]の書き込みが成功したあとに呼ぶ(MCP の利用の印をつけるため)。
   * 失敗しても書き込みの結果は変えない。
   */
  onWriteSucceeded?: () => Promise<void>;

  private async headers(): Promise<Record<string, string>> {
    const idToken = await this.session.getValidIdToken();
    return {
      Authorization: `Bearer ${idToken}`,
      "Content-Type": "application/json",
    };
  }

  async getDocument(path: string): Promise<FirestoreDoc | null> {
    const res = await fetch(`${baseUrl()}/${encodePath(path)}`, {
      headers: await this.headers(),
    });
    if (res.status === 404) return null;
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new FirestoreError(data?.error?.message ?? `HTTP ${res.status}`, res.status, data);
    }
    return {
      id: lastPathSegment(data.name),
      data: decodeFields(data.fields ?? {}),
      updateTime: data.updateTime,
    };
  }

  /**
   * [operation]を実行し、返された[FirestoreWrite]をコミットする。[operation]
   * が返す書き込みに[FirestoreWrite.requireUpdateTime]が含まれ、コミット時点で
   * 対象ドキュメントが読み取り後に他から変更されていた場合(FAILED_PRECONDITION)、
   * [operation]の読み取りからやり直して最大[maxAttempts]回リトライする。
   *
   * Firestoreの明示的なトランザクション(:beginTransaction)はFirebase Authの
   * IDトークンではIAM権限が無く403になるため使えない(2026-09-09に実アカウントで
   * 確認)。代わりにcurrentDocument.updateTimeによる楽観的ロックで
   * read-modify-write競合を検出する。
   */
  async runOptimistic(
    operation: () => Promise<FirestoreWrite[]>,
    maxAttempts = 5
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const writes = await operation();
      try {
        await this.commitWrites(writes);
        try {
          await this.onWriteSucceeded?.();
        } catch {
          // 書き込みはもう通っている。計測の失敗では結果を変えない
        }
        return;
      } catch (e) {
        lastError = e;
        const raw = e instanceof FirestoreError ? (e.raw as any) : undefined;
        const isPreconditionFailed = raw?.error?.status === "FAILED_PRECONDITION";
        if (!isPreconditionFailed) {
          throw e;
        }
        // 読み取り後に他の書き込みが割り込んだ。少し待って
        // 最初から(読み取りも含めて)やり直す。
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("runOptimistic: リトライ上限に達した");
  }

  /** コレクション配下の全ドキュメントを取得する(ページングを自動で辿る)。 */
  async listDocuments(collectionPath: string): Promise<FirestoreDoc[]> {
    const results: FirestoreDoc[] = [];
    let pageToken: string | undefined;
    do {
      const url = new URL(`${baseUrl()}/${encodePath(collectionPath)}`);
      url.searchParams.set("pageSize", "300");
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const res = await fetch(url, { headers: await this.headers() });
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        throw new FirestoreError(data?.error?.message ?? `HTTP ${res.status}`, res.status, data);
      }
      for (const doc of data.documents ?? []) {
        results.push({
          id: lastPathSegment(doc.name),
          data: decodeFields(doc.fields ?? {}),
          updateTime: doc.updateTime,
        });
      }
      pageToken = data.nextPageToken;
    } while (pageToken);
    return results;
  }

  /** サーバー採番のIDで新規ドキュメントを作る。 */
  async createDocument(
    collectionPath: string,
    fields: Record<string, unknown>
  ): Promise<FirestoreDoc> {
    const res = await fetch(`${baseUrl()}/${encodePath(collectionPath)}`, {
      method: "POST",
      headers: await this.headers(),
      body: JSON.stringify({ fields: encodeFields(fields) }),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new FirestoreError(data?.error?.message ?? `HTTP ${res.status}`, res.status, data);
    }
    return { id: lastPathSegment(data.name), data: decodeFields(data.fields ?? {}) };
  }

  /** 指定パスに、全フィールドを置き換える形で書き込む(無ければ作成)。 */
  async setDocument(docPath: string, fields: Record<string, unknown>): Promise<void> {
    const res = await fetch(`${baseUrl()}/${encodePath(docPath)}`, {
      method: "PATCH",
      headers: await this.headers(),
      body: JSON.stringify({ fields: encodeFields(fields) }),
    });
    if (!res.ok) {
      const data = await parseJsonResponse(res);
      throw new FirestoreError(data?.error?.message ?? `HTTP ${res.status}`, res.status, data);
    }
  }

  /** 指定したフィールドだけを部分更新する。 */
  async updateDocument(docPath: string, fields: Record<string, unknown>): Promise<void> {
    const mask = Object.keys(fields).map((key) => `updateMask.fieldPaths=${encodeURIComponent(key)}`);
    const url = `${baseUrl()}/${encodePath(docPath)}?${mask.join("&")}`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: await this.headers(),
      body: JSON.stringify({ fields: encodeFields(fields) }),
    });
    if (!res.ok) {
      const data = await parseJsonResponse(res);
      throw new FirestoreError(data?.error?.message ?? `HTTP ${res.status}`, res.status, data);
    }
  }

  /**
   * メールアドレスから利用者の uid を探す（アプリの header_list_model.dart の _findUidByEmail と同じ。
   * users を email の一致で1件だけ引く）。見つからなければ null。
   */
  async findUidByEmail(email: string): Promise<string | null> {
    const res = await fetch(`${baseUrl()}:runQuery`, {
      method: "POST",
      headers: await this.headers(),
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "users" }],
          where: { fieldFilter: { field: { fieldPath: "email" }, op: "EQUAL", value: { stringValue: email } } },
          limit: 1,
        },
      }),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new FirestoreError(data?.error?.message ?? `HTTP ${res.status}`, res.status, data);
    }
    const hit = (Array.isArray(data) ? data : []).find((r: { document?: { name?: string } }) => r.document?.name);
    return hit ? lastPathSegment(hit.document.name) : null;
  }

  async deleteDocument(docPath: string): Promise<void> {
    const res = await fetch(`${baseUrl()}/${encodePath(docPath)}`, {
      method: "DELETE",
      headers: await this.headers(),
    });
    if (!res.ok && res.status !== 404) {
      const data = await parseJsonResponse(res);
      throw new FirestoreError(data?.error?.message ?? `HTTP ${res.status}`, res.status, data);
    }
  }

  /**
   * 複数ドキュメントへの部分更新・削除をまとめて行う。
   * マインドマップの連結リスト(prev/next/parent/child)を書き換える操作は
   * 一部だけ成功すると整合性が壊れるため、必ずこれを使う。
   *
   * Firestoreの:commitは1リクエストあたり最大500件の書き込みまでしか
   * 受け付けないため、それを超える場合は複数回のコミットに分割する
   * (分割した場合、コミット単位はそれぞれ独立したトランザクションになる)。
   */
  async commitWrites(writes: FirestoreWrite[]): Promise<void> {
    for (let i = 0; i < writes.length; i += COMMIT_CHUNK_SIZE) {
      await this.commitChunk(writes.slice(i, i + COMMIT_CHUNK_SIZE));
    }
  }

  private async commitChunk(writes: FirestoreWrite[]): Promise<void> {
    if (writes.length === 0) return;
    const body = {
      writes: writes.map((w) => {
        const name = `projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${w.path}`;
        const currentDocument = w.requireUpdateTime
          ? { currentDocument: { updateTime: w.requireUpdateTime } }
          : w.requireMissing
            ? { currentDocument: { exists: false } }
            : w.requireExists
              ? { currentDocument: { exists: true } }
              : {};
        if (w.delete) {
          return { delete: name, ...currentDocument };
        }
        if (w.arrayUnion) {
          return {
            transform: {
              document: name,
              fieldTransforms: [
                {
                  fieldPath: w.arrayUnion.field,
                  appendMissingElements: { values: w.arrayUnion.values.map(encodeValue) },
                },
              ],
            },
          };
        }
        const fields = w.fields ?? {};
        return {
          update: { name, fields: encodeFields(fields) },
          updateMask: { fieldPaths: Object.keys(fields) },
          ...currentDocument,
        };
      }),
    };
    const res = await fetch(`${baseUrl()}:commit`, {
      method: "POST",
      headers: await this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await parseJsonResponse(res);
      throw new FirestoreError(data?.error?.message ?? `HTTP ${res.status}`, res.status, data);
    }
  }
}

export type { FirestoreValue };
