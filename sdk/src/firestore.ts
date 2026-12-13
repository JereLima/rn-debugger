// M6 — Firestore inspector.
// Captura ops do Firestore e emite: fs.op (contadores desktop), network.req/res
// sintéticas (NetworkTab, url firestore://<path>) e console.log "[fs] ...".
//
// Estratégia de patch (duas camadas, prototype primeiro):
// - RNFB (v26/v27, modular e compat): as funções modulares delegam para métodos
//   de instância (getDoc(ref) -> ref.get(), setDoc(ref,d) -> ref.set(d),
//   onSnapshot(ref,cb) -> ref.onSnapshot(cb)), então patchear os prototypes de
//   DocumentReference/Query intercepta qualquer forma de uso — import direto,
//   namespace ou firestore().collection() — mesmo quando os exports do módulo
//   são somente-leitura (getters do Babel, ex.: RNFB v27).
// - JS SDK (firebase/firestore): os métodos modulares chamam helpers internos
//   e NÃO passam pelos prototypes; nesse caso quem assume é o patch na api
//   (exports CJS graváveis via Metro), como antes.
// Ops cobertas pelo prototype NÃO são re-patcheadas na api (sem contagem dupla).
//
// Regras de cobrança do Firestore (documentadas):
// - query/getDocs: 1 read por doc retornado; getDoc: 1 se exists.
// - listener: inicial = docs entregues; updates: apenas added+modified (removed não cobra).
// - setDoc/updateDoc/addDoc: 1 write; deleteDoc: 1 delete; batch/transaction somam no commit.
// - leituras de cache (getDocFromCache etc.): 0 reads.

import { onDeviceCommand } from "./commands";
import { safeSerialize } from "./serializer";

type Send = (msg: object) => void;

export interface FirestoreDebugOptions {
  /** Logar cada op no console do device (default true). */
  log?: boolean;
}

let seq = 0;
const nextId = () => `fs_${++seq}`;

const MAX_LABEL = 120;

/** Avisa uma única vez por mensagem — patch que falha não pode ser invisível. */
const warned = new Set<string>();
function warnOnce(msg: string) {
  if (warned.has(msg)) return;
  warned.add(msg);
  try { console.warn(msg); } catch { /* ignore */ }
}

function safeCall<T>(fn: () => T): T | null {
  try { return fn(); } catch { return null; }
}

/** Probe local (sem rede): criar refs não emite nada, só serve para alcançar os prototypes. */
const PROBE_COL = "__rn_debugger_probe__";
const PROBE_DOC = "__probe__";

/** Instância Firestore utilizável para probes/fs.run: db explícito, api.getFirestore(),
 *  a própria api quando ela É a instância, ou api() no estilo compat. */
function resolveFirestoreInstance(api: any, db: any): any {
  if (db && typeof db === "object" && typeof db.collection === "function") return db;
  const viaGet = safeCall(() => (typeof api?.getFirestore === "function" ? api.getFirestore() : null));
  if (viaGet) return viaGet;
  if (api && typeof api.collection === "function" && typeof api.getDocs !== "function") return api;
  if (typeof api === "function") return safeCall(() => api());
  return null;
}

function makeCollectionRef(api: any, inst: any, path: string): any {
  return (
    safeCall(() => (inst && typeof api?.collection === "function" ? api.collection(inst, path) : null)) ??
    safeCall(() => (typeof inst?.collection === "function" ? inst.collection(path) : null)) ??
    safeCall(() => (typeof api?.collection === "function" ? api.collection(path) : null))
  );
}

function makeDocRef(api: any, inst: any, segments: string[]): any {
  return (
    safeCall(() => (inst && typeof api?.doc === "function" ? api.doc(inst, ...segments) : null)) ??
    safeCall(() => (typeof inst?.doc === "function" ? inst.doc(segments.join("/")) : null)) ??
    safeCall(() => {
      const col = makeCollectionRef(api, inst, segments.slice(0, -1).join("/"));
      return col && typeof col.doc === "function" ? col.doc(segments[segments.length - 1]) : null;
    })
  );
}

function labelOf(ref: any): string {
  try {
    if (typeof ref === "string") return ref.slice(0, MAX_LABEL);
    const p = ref?.__dbPath ?? ref?.path;
    if (typeof p === "string" && p) return p.slice(0, MAX_LABEL);
  } catch { /* ignore */ }
  return "query";
}

/** Payload de um write: (ref, data) | (ref, "campo", valor). */
function writePayload(rest: any[]): unknown {
  try {
    if (rest.length === 1) return rest[0];
    if (rest.length === 2 && typeof rest[0] === "string") return { [rest[0]]: rest[1] };
  } catch { /* ignore */ }
  return undefined; // merge/FieldPath/arrayUnion… — sem payload simples
}

/** Firestore-specific: Timestamp → ISO, GeoPoint → lat/lng; depois safeSerialize (caps). */
function plainFirestore(value: unknown): unknown {
  try {
    const json = JSON.stringify(value, (_k, v: any) => {
      if (v && typeof v === "object") {
        if (typeof v.toDate === "function") return v.toDate().toISOString();
        if (typeof v.latitude === "number" && typeof v.longitude === "number") {
          return { lat: v.latitude, lng: v.longitude };
        }
      }
      return v;
    });
    if (json !== undefined) return JSON.parse(json);
  } catch { /* circular/exótico → fallback */ }
  return safeSerialize(value);
}

/** Amostra dos docs de um snapshot (cap de 3) — o feed mostra o dado, não só a contagem. */
const DOCS_CAP = 3;
function docsOfSnapshot(snap: any): unknown {
  try {
    if (snap && typeof snap.size === "number" && Array.isArray(snap.docs)) {
      const docs = snap.docs.slice(0, DOCS_CAP).map((d: any) => ({ id: d.id, ...(d.data?.() ?? {}) }));
      const more = snap.size > DOCS_CAP ? { more: snap.size - DOCS_CAP } : {};
      return plainFirestore({ docs, ...more });
    }
    if (snap && typeof snap.exists === "function") {
      return plainFirestore(snap.exists() ? { id: snap.id, ...snap.data() } : { missing: true });
    }
  } catch { /* ignore */ }
  return undefined;
}

/** Mudanças de um evento de listener (added/modified/removed), cap de 5 —
 *  removed não cobra read, mas passa a aparecer no feed em vez de passar batido. */
const CHANGES_CAP = 5;
function changesOfSnapshot(snap: any): unknown {
  try {
    if (typeof snap?.docChanges !== "function") return undefined;
    const ch = snap.docChanges();
    if (!Array.isArray(ch) || ch.length === 0) return undefined;
    const changes = ch.slice(0, CHANGES_CAP).map((c: any) => ({
      type: c?.type, id: c?.doc?.id, ...(c?.doc?.data?.() ?? {}),
    }));
    const more = ch.length > CHANGES_CAP ? { more: ch.length - CHANGES_CAP } : {};
    return plainFirestore({ changes, ...more });
  } catch { /* ignore */ }
  return undefined;
}

/** Comandos desktop→device (fs.run): executa writes com as funções JÁ
 *  INSTRUMENTADAS — a op volta pro feed do desktop como se o app tivesse feito.
 *  Handler registrado uma única vez; api/db/send são atualizáveis a cada
 *  debugFirestore() (Fast Refresh pode re-chamar com outro objeto). */
let fsRunCurrent: { api: any; db: any; send: Send } | null = null;
let fsRunRegistered = false;
export function registerFsRun(api: any, db: any, send: Send): void {
  fsRunCurrent = { api, db, send };
  if (fsRunRegistered) return;
  fsRunRegistered = true;
  onDeviceCommand(async (msg: any) => {
    const cur = fsRunCurrent;
    const sendNow: Send = cur?.send ?? (() => { /* sem canal */ });
    try {
      if (msg?.type !== "fs.run") return;
      const reply = (ok: boolean, text: string, docId?: string) => {
        try {
          sendNow({
            v: 1, type: "fs.result", ts: Date.now(), reqId: msg.reqId, ok, text,
            ...(docId ? { docId } : {}),
          });
        } catch { /* ignore */ }
      };
      const curApi = cur?.api;
      if (!curApi) return reply(false, "API Firestore indisponível neste build");
      const op = String(msg.op ?? "");
      const segments = String(msg.path ?? "").split("/").filter(Boolean);
      if (segments.length === 0) return reply(false, "path vazio");
      if (op === "add") {
        if (segments.length !== 1) return reply(false, '"add" exige só a coleção — a id é gerada');
        const inst = resolveFirestoreInstance(curApi, cur?.db);
        const colRef = makeCollectionRef(curApi, inst, segments[0]);
        if (!colRef) return reply(false, "API Firestore indisponível neste build");
        const ref = typeof curApi.addDoc === "function" ? await curApi.addDoc(colRef, msg.data ?? {}) : await colRef.add(msg.data ?? {});
        return reply(true, `${segments[0]}/${ref.id}`, ref.id);
      }
      // set/update/delete exigem path de documento: col/docId (…/col/docId)
      if (segments.length % 2 !== 0) {
        return reply(false, `op "${op}" exige path de documento: col/docId`);
      }
      const inst = resolveFirestoreInstance(curApi, cur?.db);
      const ref = makeDocRef(curApi, inst, segments);
      if (!ref) return reply(false, "API Firestore indisponível neste build");
      if (op === "set") { await (typeof curApi.setDoc === "function" ? curApi.setDoc(ref, msg.data ?? {}) : ref.set(msg.data ?? {})); return reply(true, `set ${msg.path}`); }
      if (op === "update") { await (typeof curApi.updateDoc === "function" ? curApi.updateDoc(ref, msg.data ?? {}) : ref.update(msg.data ?? {})); return reply(true, `update ${msg.path}`); }
      if (op === "delete") { await (typeof curApi.deleteDoc === "function" ? curApi.deleteDoc(ref) : ref.delete()); return reply(true, `delete ${msg.path}`); }
      reply(false, `op desconhecida: "${op}"`);
    } catch (e) {
      try {
        sendNow({
          v: 1, type: "fs.result", ts: Date.now(), reqId: msg?.reqId, ok: false,
          text: String((e as Error).message ?? e),
        });
      } catch { /* ignore */ }
    }
  });
}

/** Patch do Firestore (RNFB v26+ e JS SDK). Idempotente por função
 *  (__dbPatched) nos dois níveis — api e prototype. */
export function patchFirestore(
  send: Send,
  api: any,
  db: any,
  options: FirestoreDebugOptions = {},
): void {
  if (!api) return;
  // Em namespace selado esta atribuição lança (strict mode): não é fatal —
  // a idempotência real é o __dbPatched de cada wrapper, e o prototype é global.
  try { (api as any).__dbFirestore = true; } catch { /* namespace selado: segue mesmo assim */ }
  const shouldLog = options.log !== false;

  const emit = (op: "read" | "write" | "delete", n: number, path: string, fn: string, data?: unknown) => {
    try {
      send({
        v: 1, type: "fs.op", ts: Date.now(), op, n, path, detail: fn,
        ...(data !== undefined ? { data } : {}),
      });
    } catch { /* nunca quebrar o app do usuário */ }
    if (shouldLog) {
      try {
        const tag = op === "delete" ? "warn" : "log";
        (console as any)[tag](`[fs] ${op} ${path}${n !== 1 ? ` ×${n}` : ""} (${fn})`);
      } catch { /* ignore */ }
    }
  };

  const netReq = (id: string, op: "read" | "write" | "delete", path: string, fn: string) => {
    try {
      send({
        v: 1, type: "network.req", id, ts: Date.now(),
        method: op.toUpperCase(), url: `firestore://${path}`, headers: {}, body: fn,
      });
    } catch { /* ignore */ }
  };
  const netRes = (id: string, path: string, duration: number, note?: string, status = 200) => {
    try {
      send({
        v: 1, type: "network.res", id, ts: Date.now(),
        status, url: `firestore://${path}`, duration, headers: {}, body: note,
      });
    } catch { /* ignore */ }
  };

  const patchFailures: string[] = [];
  const set = (name: string, impl: (this: any, ...args: any[]) => unknown): boolean => {
    const orig = (api as any)[name];
    if (typeof orig !== "function") return false;
    if ((orig as any).__dbPatched) return true; // já instrumentada (re-chamada/Fast Refresh)
    (impl as any).__dbOrig = orig;
    // Exports getter-only (Babel defineProperty sem setter, ex.: RNFB v27) lançam
    // em strict mode — e em sloppy mode falham em silêncio. Por isso verificamos
    // se o valor realmente trocou antes de declarar sucesso.
    let ok = false;
    try { (api as any)[name] = impl; ok = (api as any)[name] === impl; } catch { ok = false; }
    if (!ok) {
      try {
        Object.defineProperty(api, name, { value: impl, writable: true, configurable: true });
        ok = (api as any)[name] === impl;
      } catch { ok = false; }
    }
    if (!ok) { patchFailures.push(name); return false; }
    (impl as any).__dbPatched = true;
    return true;
  };

  const t0Of = () => Date.now();

  // ---------- listener (compartilhado: prototype e fallback api) ----------
  const makeListenerState = (path: string, id: string, t0: number) => {
    let firstEvent = true;
    const readsOf = (snap: any): number => {
      try {
        if (typeof snap?.size === "number") { // QuerySnapshot
          if (firstEvent) return snap.size;
          const ch = typeof snap.docChanges === "function" ? snap.docChanges() : [];
          return ch.filter((c: any) => c.type === "added" || c.type === "modified").length;
        }
        if (snap && typeof snap.exists === "function") { // DocumentSnapshot
          if (firstEvent) return snap.exists() ? 1 : 0;
          return 0; // updates de doc listener não cobram
        }
      } catch { /* ignore */ }
      return 0;
    };
    const wrapCb = (cb: (s: any) => unknown) => (snap: any) => {
      const n = readsOf(snap);
      let data: unknown;
      if (firstEvent) {
        data = docsOfSnapshot(snap); // amostra dos docs iniciais
        firstEvent = false;
        netRes(id, path, Date.now() - t0, "listener");
      } else {
        // eventos seguintes: added/modified/removed por evento
        data = changesOfSnapshot(snap);
      }
      if (n > 0 || data !== undefined) emit("read", n, path, "onSnapshot", data);
      return cb(snap);
    };
    return { wrapCb };
  };

  const instrumentListenerArgs = (args: any[], state: { wrapCb: (cb: any) => any }) => {
    try {
      const observerIdx = args.findIndex((a) => a && typeof a === "object" && typeof (a as any).next === "function");
      if (observerIdx >= 0) {
        const obs = { ...(args[observerIdx] as any) };
        obs.next = state.wrapCb(obs.next.bind(args[observerIdx]));
        args[observerIdx] = obs;
      } else {
        const cbIdx = args.findIndex((a) => typeof a === "function");
        if (cbIdx >= 0) args[cbIdx] = state.wrapCb(args[cbIdx]);
      }
    } catch { /* args fora do previsto: listener sem contagem */ }
  };

  // ---------- prototypes (alvo principal no RNFB) ----------
  // Descobertos via refs de probe. `covered` marca o que o prototype já
  // intercepta — o fallback api abaixo só patcheia o que restou (JS SDK etc.).
  const covered: Record<string, boolean> = {
    getDoc: false, getDocs: false, setDoc: false, updateDoc: false,
    deleteDoc: false, onSnapshot: false, addDoc: false, writeBatch: false,
  };
  let coveredDocSnap = false;
  let coveredQuerySnap = false;

  const countDocs = (snap: any) => (typeof snap?.size === "number" ? snap.size : Array.isArray(snap?.docs) ? snap.docs.length : 0);
  const countDoc = (snap: any) => { try { return typeof snap?.exists === "function" && snap.exists() ? 1 : 0; } catch { return 0; } };

  const ownerProto = (obj: any, method: string): any => {
    let p = obj ? Object.getPrototypeOf(obj) : null;
    while (p) {
      const desc = Object.getOwnPropertyDescriptor(p, method);
      if (desc && typeof desc.value === "function") return p;
      p = Object.getPrototypeOf(p);
    }
    return null;
  };

  const patchProto = (obj: any, method: string, factory: (orig: any) => any): boolean => {
    const proto = ownerProto(obj, method);
    if (!proto) return false;
    const orig = proto[method];
    if ((orig as any).__dbPatched) return true;
    const impl = factory(orig);
    (impl as any).__dbOrig = orig;
    (impl as any).__dbPatched = true;
    try { proto[method] = impl; } catch { return false; }
    return proto[method] === impl;
  };

  const wrapProtoListener = (orig: any) => function (this: any, ...args: any[]) {
    const path = labelOf(this);
    const id = nextId();
    const t0 = t0Of();
    instrumentListenerArgs(args, makeListenerState(path, id, t0));
    netReq(id, "read", path, "onSnapshot");
    return orig.call(this, ...args);
  };

  try {
    const inst = resolveFirestoreInstance(api, db);
    const colProbe = inst ? makeCollectionRef(api, inst, PROBE_COL) : null;
    const docProbe = colProbe ? makeDocRef(api, inst, [PROBE_COL, PROBE_DOC]) : null;
    const queryProbe = colProbe
      ? (safeCall(() => (typeof (api as any).query === "function" ? (api as any).query(colProbe) : null)) ?? colProbe)
      : null;

    if (docProbe) {
      if (patchProto(docProbe, "get", (orig) => async function (this: any, options?: any) {
        const id = nextId(), t0 = t0Of(), path = labelOf(this);
        const source = options?.source;
        const isCache = source === "cache";
        const detail = isCache ? "getDocFromCache" : source === "server" ? "getDocFromServer" : "getDoc";
        netReq(id, "read", path, detail);
        try {
          const snap = await orig.call(this, options);
          if (isCache) {
            if (shouldLog) { try { console.log(`[fs] read ${path} ×0 (getDocFromCache cache — grátis)`); } catch { /* ignore */ } }
            netRes(id, path, Date.now() - t0, "cache (0 reads)");
          } else {
            emit("read", countDoc(snap), path, detail, docsOfSnapshot(snap));
            netRes(id, path, Date.now() - t0, countDoc(snap) ? "1 doc" : "missing");
          }
          return snap;
        } catch (e) { netRes(id, path, Date.now() - t0, String(e), 0); throw e; }
      })) covered.getDoc = true;

      if (patchProto(docProbe, "set", (orig) => async function (this: any, data: any, options?: any) {
        const id = nextId(), t0 = t0Of(), path = labelOf(this);
        netReq(id, "write", path, "setDoc");
        try {
          const out = await orig.call(this, data, options);
          emit("write", 1, path, "setDoc", plainFirestore(data));
          netRes(id, path, Date.now() - t0);
          return out;
        } catch (e) { netRes(id, path, Date.now() - t0, String(e), 0); throw e; }
      })) covered.setDoc = true;

      if (patchProto(docProbe, "update", (orig) => async function (this: any, ...args: any[]) {
        const id = nextId(), t0 = t0Of(), path = labelOf(this);
        netReq(id, "write", path, "updateDoc");
        try {
          const out = await orig.call(this, ...args);
          emit("write", 1, path, "updateDoc", plainFirestore(writePayload(args)));
          netRes(id, path, Date.now() - t0);
          return out;
        } catch (e) { netRes(id, path, Date.now() - t0, String(e), 0); throw e; }
      })) covered.updateDoc = true;

      if (patchProto(docProbe, "delete", (orig) => async function (this: any) {
        const id = nextId(), t0 = t0Of(), path = labelOf(this);
        netReq(id, "delete", path, "deleteDoc");
        try {
          const out = await orig.call(this);
          emit("delete", 1, path, "deleteDoc");
          netRes(id, path, Date.now() - t0);
          return out;
        } catch (e) { netRes(id, path, Date.now() - t0, String(e), 0); throw e; }
      })) covered.deleteDoc = true;

      if (patchProto(docProbe, "onSnapshot", wrapProtoListener)) coveredDocSnap = true;
    }

    if (queryProbe) {
      if (patchProto(queryProbe, "get", (orig) => async function (this: any, options?: any) {
        const id = nextId(), t0 = t0Of(), path = labelOf(this);
        const source = options?.source;
        const isCache = source === "cache";
        const detail = isCache ? "getDocsFromCache" : source === "server" ? "getDocsFromServer" : "getDocs";
        netReq(id, "read", path, detail);
        try {
          const snap = await orig.call(this, options);
          if (isCache) {
            if (shouldLog) { try { console.log(`[fs] read ${path} ×0 (getDocsFromCache cache — grátis)`); } catch { /* ignore */ } }
            netRes(id, path, Date.now() - t0, "cache (0 reads)");
          } else {
            emit("read", countDocs(snap), path, detail, docsOfSnapshot(snap));
            netRes(id, path, Date.now() - t0, `${countDocs(snap)} docs`);
          }
          return snap;
        } catch (e) { netRes(id, path, Date.now() - t0, String(e), 0); throw e; }
      })) covered.getDocs = true;

      if (patchProto(queryProbe, "onSnapshot", wrapProtoListener)) coveredQuerySnap = true;
    }

    covered.onSnapshot = coveredDocSnap && coveredQuerySnap;

    if (colProbe) {
      if (covered.setDoc) {
        // RNFB: collection.add() delega para documentRef.set() — o prototype
        // de DocumentReference acima já emite essa escrita (com o path do doc).
        covered.addDoc = true;
      } else if (patchProto(colProbe, "add", (orig) => async function (this: any, data: any) {
        const id = nextId(), t0 = t0Of(), path = labelOf(this);
        netReq(id, "write", path, "addDoc");
        try {
          const out = await orig.call(this, data);
          emit("write", 1, path, "addDoc", plainFirestore(data));
          netRes(id, path, Date.now() - t0);
          return out;
        } catch (e) { netRes(id, path, Date.now() - t0, String(e), 0); throw e; }
      })) covered.addDoc = true;
    }

    const batchProbe = inst
      ? safeCall(() => (typeof (api as any).writeBatch === "function" ? (api as any).writeBatch(inst) : (inst as any).writeBatch?.()))
      : null;
    if (batchProbe) {
      const batchCounts = new WeakMap<object, { w: number; d: number }>();
      const counters = (b: any) => {
        let c = batchCounts.get(b);
        if (!c) { c = { w: 0, d: 0 }; batchCounts.set(b, c); }
        return c;
      };
      let batchOk = false;
      if (patchProto(batchProbe, "set", (orig) => function (this: any, ref: any, ...a: any[]) { counters(this).w += 1; return orig.call(this, ref, ...a); })) batchOk = true;
      if (patchProto(batchProbe, "update", (orig) => function (this: any, ref: any, ...a: any[]) { counters(this).w += 1; return orig.call(this, ref, ...a); })) batchOk = true;
      if (patchProto(batchProbe, "delete", (orig) => function (this: any, ref: any) { counters(this).d += 1; return orig.call(this, ref); })) batchOk = true;
      if (patchProto(batchProbe, "commit", (orig) => async function (this: any) {
        const id = nextId(), t0 = t0Of(), c = counters(this);
        netReq(id, "write", "batch", "batch.commit");
        try {
          const out = await orig.call(this);
          if (c.w) emit("write", c.w, "batch", "batch");
          if (c.d) emit("delete", c.d, "batch", "batch");
          netRes(id, "batch", Date.now() - t0, `w=${c.w} d=${c.d}`);
          return out;
        } catch (e) { netRes(id, "batch", Date.now() - t0, String(e), 0); throw e; }
      })) batchOk = true;
      covered.writeBatch = batchOk;
    }
  } catch { /* discovery/probe falhou: fallback api abaixo assume */ }

  // ---------- refs/queries: propagar labels de path ----------
  for (const name of ["collection", "doc", "collectionGroup"]) {
    const orig = (api as any)[name];
    if (typeof orig !== "function") continue;
    set(name, function (db2: any, ...rest: any[]) {
      const ref = orig(db2, ...rest);
      try {
        if (ref && typeof ref === "object" && typeof ref.path === "string") {
          (ref as any).__dbPath = ref.path;
        }
      } catch { /* ignore */ }
      return ref;
    });
  }
  // query builders: cada um recebe a ref/query como 1º arg e devolve nova query —
  // herdamos o __dbPath para o resultado.
  const QB = ["query", "where", "orderBy", "limit", "limitToLast", "startAt",
    "startAfter", "endAt", "endBefore", "withConverter"];
  for (const name of QB) {
    const orig = (api as any)[name];
    if (typeof orig !== "function") continue;
    set(name, function (first: any, ...rest: any[]) {
      const out = orig(first, ...rest);
      try {
        if (out && typeof out === "object") {
          const src = first?.__dbPath ?? first?.path;
          if (typeof src === "string" && src) (out as any).__dbPath = src;
        }
      } catch { /* ignore */ }
      return out;
    });
  }

  // ---------- reads ----------
  const wrapRead = (name: string, count: (snap: any) => number, note: (snap: any) => string) => {
    const orig = (api as any)[name];
    if (typeof orig !== "function") return;
    set(name, async function (ref: any, ...rest: any[]) {
      const id = nextId(), t0 = t0Of(), path = labelOf(ref);
      netReq(id, "read", path, name);
      try {
        const snap = await orig(ref, ...rest);
        emit("read", count(snap), path, name, docsOfSnapshot(snap));
        netRes(id, path, Date.now() - t0, note(snap));
        return snap;
      } catch (e) {
        netRes(id, path, Date.now() - t0, String(e), 0);
        throw e;
      }
    });
  };

  // Se uma chamada anterior patcheou via api (sem instância) e agora o
  // prototype assumiu, restaura as funções originais da api — senão a op
  // emitiria duas vezes (wrapper da api + prototype).
  const unwrap = (name: string) => {
    const cur = (api as any)[name];
    if (!cur?.__dbPatched || typeof cur.__dbOrig !== "function") return;
    try { (api as any)[name] = cur.__dbOrig; } catch {
      try { Object.defineProperty(api, name, { value: cur.__dbOrig, writable: true, configurable: true }); } catch { /* selado: nada a restaurar */ }
    }
  };
  if (covered.getDoc) { unwrap("getDoc"); unwrap("getDocFromServer"); unwrap("getDocFromCache"); }
  if (covered.getDocs) { unwrap("getDocs"); unwrap("getDocsFromServer"); unwrap("getDocsFromCache"); }
  if (covered.setDoc) unwrap("setDoc");
  if (covered.updateDoc) unwrap("updateDoc");
  if (covered.addDoc) unwrap("addDoc");
  if (covered.deleteDoc) unwrap("deleteDoc");
  if (coveredDocSnap && coveredQuerySnap) unwrap("onSnapshot");
  if (covered.writeBatch) unwrap("writeBatch");

  // Fallback api: só roda para ops que o prototype não cobriu (JS SDK etc.).
  if (!covered.getDocs) {
    wrapRead(
      "getDocs",
      (snap) => (typeof snap?.size === "number" ? snap.size : Array.isArray(snap?.docs) ? snap.docs.length : Array.isArray(snap) ? snap.length : 0),
      (snap) => `${typeof snap?.size === "number" ? snap.size : "?"} docs`,
    );
    wrapRead(
      "getDocsFromServer",
      (snap) => (typeof snap?.size === "number" ? snap.size : 0),
      (snap) => `${typeof snap?.size === "number" ? snap.size : "?"} docs (server)`,
    );
  }
  if (!covered.getDoc) {
    wrapRead(
      "getDoc",
      (snap) => { try { return typeof snap?.exists === "function" && snap.exists() ? 1 : 0; } catch { return 0; } },
      (snap) => { try { return snap?.exists?.() ? "1 doc" : "missing"; } catch { return "?"; } },
    );
    wrapRead(
      "getDocFromServer",
      (snap) => { try { return typeof snap?.exists === "function" && snap.exists() ? 1 : 0; } catch { return 0; } },
      () => "1 doc (server)",
    );
  }
  // cache: não cobra reads — sem fs.op, só visibilidade.
  for (const name of ["getDocFromCache", "getDocsFromCache"]) {
    if (name === "getDocFromCache" && covered.getDoc) continue;
    if (name === "getDocsFromCache" && covered.getDocs) continue;
    const orig = (api as any)[name];
    if (typeof orig !== "function") continue;
    set(name, async function (ref: any, ...rest: any[]) {
      const id = nextId(), t0 = t0Of(), path = labelOf(ref);
      netReq(id, "read", path, `${name} (cache)`);
      try {
        const snap = await orig(ref, ...rest);
        if (shouldLog) { try { console.log(`[fs] read ${path} ×0 (${name} cache — grátis)`); } catch { /* ignore */ } }
        netRes(id, path, Date.now() - t0, "cache (0 reads)");
        return snap;
      } catch (e) {
        netRes(id, path, Date.now() - t0, String(e), 0);
        throw e;
      }
    });
  }

  // ---------- writes ----------
  const wrapWrite = (name: string, op: "write" | "delete") => {
    const orig = (api as any)[name];
    if (typeof orig !== "function") return;
    set(name, async function (ref: any, ...rest: any[]) {
      const id = nextId(), t0 = t0Of(), path = labelOf(ref);
      netReq(id, op, path, name);
      try {
        const out = await orig(ref, ...rest);
        const data = op === "write" ? plainFirestore(writePayload(rest)) : undefined;
        emit(op, 1, path, name, data);
        netRes(id, path, Date.now() - t0);
        return out;
      } catch (e) {
        netRes(id, path, Date.now() - t0, String(e), 0);
        throw e;
      }
    });
  };
  if (!covered.setDoc) wrapWrite("setDoc", "write");
  if (!covered.updateDoc) wrapWrite("updateDoc", "write");
  if (!covered.addDoc) wrapWrite("addDoc", "write");
  if (!covered.deleteDoc) wrapWrite("deleteDoc", "delete");

  // ---------- onSnapshot (fallback api; no RNFB o prototype já cobriu) ----------
  // Só instala se NENHUM dos dois prototypes foi patcheado — caso contrário
  // haveria emissão dupla no tipo coberto.
  if (!coveredDocSnap && !coveredQuerySnap) {
    const orig = (api as any).onSnapshot;
    if (typeof orig === "function") {
      set("onSnapshot", function (ref: any, ...args: any[]) {
        const path = labelOf(ref);
        const id = nextId();
        const t0 = t0Of();
        instrumentListenerArgs(args, makeListenerState(path, id, t0));
        netReq(id, "read", path, "onSnapshot");
        return orig(ref, ...args);
      });
    }
  }

  // ---------- writeBatch (fallback api) ----------
  if (!covered.writeBatch) {
    const orig = (api as any).writeBatch;
    if (typeof orig === "function") {
      set("writeBatch", function (db2: any, ...rest: any[]) {
        const batch = orig(db2, ...rest);
        try {
          if (!batch || typeof batch.set !== "function" || (batch as any).__dbBatch) return batch;
          (batch as any).__dbBatch = true;
          let w = 0;
          let d = 0;
          const origSet = batch.set.bind(batch);
          batch.set = (r: any, ...a: any[]) => { w += 1; return origSet(r, ...a); };
          const origUpdate = batch.update?.bind(batch);
          if (origUpdate) batch.update = (r: any, ...a: any[]) => { w += 1; return origUpdate(r, ...a); };
          const origDelete = batch.delete?.bind(batch);
          if (origDelete) batch.delete = (r: any) => { d += 1; return origDelete(r); };
          const origCommit = batch.commit.bind(batch);
          batch.commit = async () => {
            const id = nextId(), t0 = t0Of();
            netReq(id, "write", "batch", "batch.commit");
            try {
              const out = await origCommit();
              if (w) emit("write", w, "batch", "batch");
              if (d) emit("delete", d, "batch", "batch");
              netRes(id, "batch", Date.now() - t0, `w=${w} d=${d}`);
              return out;
            } catch (e) {
              netRes(id, "batch", Date.now() - t0, String(e), 0);
              throw e;
            }
          };
        } catch { /* batch selado: sem instrumentação */ }
        return batch;
      });
    }
  }

  // ---------- runTransaction ----------
  {
    const orig = (api as any).runTransaction;
    if (typeof orig === "function") {
      set("runTransaction", function (db2: any, fn: (tx: any) => any, ...rest: any[]) {
        return orig(db2, function (tx: any) {
          try {
            if (!tx || (tx as any).__dbTx) return fn(tx);
            (tx as any).__dbTx = true;
            let r = 0;
            let w = 0;
            let d = 0;
            const origGet = tx.get?.bind(tx);
            if (origGet) {
              tx.get = async (ref: any, ...a: any[]) => {
                const snap = await origGet(ref, ...a);
                try { if (typeof snap?.exists === "function" && snap.exists()) r += 1; } catch { /* ignore */ }
                return snap;
              };
            }
            const origSet = tx.set?.bind(tx);
            if (origSet) tx.set = (rr: any, ...a: any[]) => { w += 1; return origSet(rr, ...a); };
            const origUpdate = tx.update?.bind(tx);
            if (origUpdate) tx.update = (rr: any, ...a: any[]) => { w += 1; return origUpdate(rr, ...a); };
            const origDelete = tx.delete?.bind(tx);
            if (origDelete) tx.delete = (rr: any) => { d += 1; return origDelete(rr); };

            const out = fn(tx);
            if (out && typeof out.then === "function") {
              out.then(
                () => {
                  if (r) emit("read", r, "transaction", "runTransaction");
                  if (w) emit("write", w, "transaction", "runTransaction");
                  if (d) emit("delete", d, "transaction", "runTransaction");
                },
                () => { /* tx abortada: sem op */ },
              );
            }
            return out;
          } catch { return fn(tx); }
        }, ...rest);
      });
    }
  }

  // Aviso único e acionável — só se uma op essencial ficou sem NENHUMA camada
  // (exports somente-leitura E prototype não alcançável). Se o prototype cobriu,
  // namespace somente-leitura funciona sem warning e sem fachada.
  const essentialCovered: Record<string, boolean> = {
    getDoc: covered.getDoc, getDocs: covered.getDocs, setDoc: covered.setDoc,
    updateDoc: covered.updateDoc, addDoc: covered.addDoc, deleteDoc: covered.deleteDoc,
    onSnapshot: covered.onSnapshot,
  };
  const uncovered = Object.keys(essentialCovered).filter(
    (n) => !essentialCovered[n] && patchFailures.includes(n) && typeof (api as any)[n] === "function",
  );
  if (uncovered.length > 0) {
    warnOnce(
      `rn-debugger: could not patch Firestore (${uncovered.join(", ")}) — module exports are read-only ` +
        `and no Firestore instance was available for prototype patching. Pass a Firestore instance as the ` +
        `second argument, or a mutable facade (the same object your app code imports from) to debugFirestore().`,
    );
  }
}
