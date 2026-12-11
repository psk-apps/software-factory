import test from "node:test";
import assert from "node:assert/strict";
import { createGateway, createShare, emptyState, findShare, MAX_FAILURES, newToken, prune, recordFailure, revokeShare, type ShareState } from "./share.ts";

const NOW = 1_800_000_000_000;
const H = 3600_000;

function setup(opts: { upstream?: (url: string, init: RequestInit) => Response; port?: number | null } = {}) {
  let state: ShareState = emptyState();
  let now = NOW;
  const calls: { url: string; init: RequestInit }[] = [];
  const gateway = createGateway({
    get: () => state, set: (s) => { state = s; },
    port: async () => opts.port === undefined ? 5001 : opts.port,
    now: () => now,
    fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return (opts.upstream ?? (() => new Response("<h1>App</h1>", { headers: { "content-type": "text/html" } })))(url, init); }) as any,
  });
  const make = (hours = 24) => {
    const r = createShare(state, { repo: "o/r", issue: 3, hours, now });
    state = r.state;
    return r.token;
  };
  return { gateway, make, calls, get state() { return state; }, advance: (ms: number) => { now += ms; } };
}
const req = (path: string, init: RequestInit & { cookie?: string; html?: boolean } = {}) =>
  new Request(`https://x.ts.net:8443${path}`, { ...init, headers: { ...(init.cookie ? { cookie: init.cookie } : {}), ...(init.html ? { accept: "text/html" } : {}), ...(init.headers as any) } });
const form = (code: string) => ({ method: "POST", body: new URLSearchParams({ code }), headers: { "content-type": "application/x-www-form-urlencoded" } });
const cookieFrom = (res: Response) => res.headers.get("set-cookie")!.split(";")[0];

test("Token: lang, zufällig, nur Hash wird gespeichert", () => {
  const a = newToken(), b = newToken();
  assert.equal(a.length, 40);
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9]+$/);
  const { state, token } = createShare(emptyState(), { repo: "o/r", issue: 0, hours: 1, now: NOW });
  assert.ok(!JSON.stringify(state).includes(token));
  assert.ok(findShare(state, token, NOW));
  assert.equal(findShare(state, token + "x", NOW), null);
  assert.equal(findShare(state, "", NOW), null);
});

test("Freigabe läuft ab und lässt sich widerrufen", () => {
  const { state, token, share } = createShare(emptyState(), { repo: "o/r", issue: 1, hours: 1, now: NOW });
  assert.ok(findShare(state, token, NOW + H - 1));
  assert.equal(findShare(state, token, NOW + H), null);
  assert.equal(prune(state, NOW + H).shares.length, 0);
  assert.equal(findShare(revokeShare(state, share.id), token, NOW), null);
});

test("Dritter Fehlversuch sperrt und widerruft alles; neue Freigabe hebt die Sperre auf", () => {
  let st = createShare(emptyState(), { repo: "o/r", issue: 1, hours: 24, now: NOW }).state;
  st = recordFailure(st, NOW); st = recordFailure(st, NOW);
  assert.equal(st.locked, false); assert.equal(st.shares.length, 1);
  st = recordFailure(st, NOW);
  assert.equal(st.locked, true); assert.equal(st.failures, MAX_FAILURES); assert.equal(st.shares.length, 0);
  const again = createShare(st, { repo: "o/r", issue: 1, hours: 24, now: NOW + 1 });
  assert.equal(again.state.locked, false); assert.equal(again.state.failures, 0);
  assert.ok(findShare(again.state, again.token, NOW + 2));
});

test("Gateway: ohne Code nur Eingabeseite, das zählt nicht als Fehlversuch", async () => {
  const t = setup(); t.make();
  const page = await t.gateway(req("/", { html: true }));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Zugangscode/);
  assert.equal((await t.gateway(req("/style.css"))).status, 404, "Scanner ohne Cookie: nichts preisgeben");
  assert.equal(t.state.failures, 0);
  assert.equal(t.calls.length, 0, "nichts an die App weitergereicht");
});

test("Gateway: richtiger Code per Link setzt Cookie, danach läuft die App", async () => {
  const t = setup(); const token = t.make();
  const res = await t.gateway(req(`/s/${token}`));
  assert.equal(res.status, 303);
  const set = res.headers.get("set-cookie")!;
  assert.match(set, /HttpOnly/); assert.match(set, /Secure/); assert.match(set, /SameSite=Lax/);
  const app = await t.gateway(req("/seite?x=1", { cookie: cookieFrom(res) + "; app=1" }));
  assert.equal(app.status, 200);
  assert.match(await app.text(), /App/);
  assert.equal(t.calls[0].url, "http://127.0.0.1:5001/seite?x=1");
  assert.equal((t.calls[0].init.headers as Headers).get("cookie"), "app=1", "Zugangs-Cookie wird nicht an die App gegeben");
  assert.equal((t.calls[0].init.headers as Headers).get("accept-encoding"), "identity");
  assert.match(app.headers.get("x-robots-tag")!, /noindex/);
});

test("Gateway: richtiger Code im Formular", async () => {
  const t = setup(); const token = t.make();
  const res = await t.gateway(req("/unlock", form(token)));
  assert.equal(res.status, 303);
  assert.ok(cookieFrom(res).startsWith("sf_share="));
});

test("Gateway: 3 falsche Codes sperren, auch der richtige geht dann nicht mehr", async () => {
  const t = setup(); const token = t.make();
  const a = await t.gateway(req("/unlock", form("falsch1"))); assert.equal(a.status, 403); assert.match(await a.text(), /1 von 3/);
  const b = await t.gateway(req("/s/AAAAAAAAAAAAAAAA")); assert.equal(b.status, 403); assert.match(await b.text(), /2 von 3/);
  const good = await t.gateway(req(`/s/${token}`)); assert.equal(good.status, 303, "dazwischen der richtige Code funktioniert noch");
  const c = await t.gateway(req("/unlock", form("falsch3")));
  assert.equal(c.status, 423); assert.match(await c.text(), /Gesperrt/);
  assert.equal(t.state.locked, true);
  assert.equal((await t.gateway(req(`/s/${token}`))).status, 423, "richtiger Code nach der Sperre");
  assert.equal((await t.gateway(req("/", { cookie: cookieFrom(good) }))).status, 423, "alte Sitzung nach der Sperre");
  assert.equal(t.calls.length, 0);
});

test("Gateway: nach der Sperre öffnet eine neue Freigabe wieder", async () => {
  const t = setup(); t.make();
  for (let i = 0; i < 3; i++) await t.gateway(req("/unlock", form("falsch" + i)));
  assert.equal(t.state.locked, true);
  const fresh = t.make();
  assert.equal((await t.gateway(req(`/s/${fresh}`))).status, 303);
});

test("Gateway: abgelaufene Freigabe", async () => {
  const t = setup(); const token = t.make(1);
  const ok = await t.gateway(req(`/s/${token}`));
  t.advance(2 * H);
  assert.equal((await t.gateway(req("/", { cookie: cookieFrom(ok), html: true }))).status, 200);
  assert.equal(t.calls.length, 0, "Eingabeseite statt App");
});

test("Gateway: Vorschau läuft nicht → freundliche Seite; interne Adresse wird nicht verraten", async () => {
  const off = setup({ port: null }); const token = off.make();
  const res = await off.gateway(req(`/s/${token}`));
  const down = await off.gateway(req("/", { cookie: cookieFrom(res) }));
  assert.equal(down.status, 502); assert.match(await down.text(), /läuft nicht/);

  const redir = setup({ upstream: () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:5001/login?next=%2F", "set-cookie": "sid=1; Path=/" } }) });
  const t2 = redir.make();
  const c = cookieFrom(await redir.gateway(req(`/s/${t2}`)));
  const r = await redir.gateway(req("/admin", { cookie: c }));
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/login?next=%2F");
  assert.equal(r.headers.get("set-cookie"), "sid=1; Path=/", "Cookies der App bleiben erhalten");
});

test("Gateway: POST-Body wird weitergegeben", async () => {
  const t = setup({ upstream: (_u, init) => new Response(String((init.body as ArrayBuffer).byteLength), { status: 201 }) });
  const c = cookieFrom(await t.gateway(req(`/s/${t.make()}`)));
  const r = await t.gateway(req("/api/x", { method: "POST", body: "hallo", cookie: c }));
  assert.equal(r.status, 201); assert.equal(await r.text(), "5");
});

test("Mehrere Apps: Canvas wechselt zwischen freigeschalteten Vorschauen", async () => {
  let state: ShareState = emptyState();
  const seen: number[] = [];
  const gateway = createGateway({
    get: () => state, set: (s) => { state = s; },
    port: async (sh) => 5000 + sh.issue, now: () => NOW,
    fetch: (async (url: string) => { seen.push(Number(new URL(url).port)); return new Response("ok"); }) as any,
  });
  const a = createShare(state, { repo: "o/a", issue: 1, hours: 24, now: NOW }); state = a.state;
  const b = createShare(state, { repo: "o/b", issue: 2, hours: 24, now: NOW }); state = b.state;
  // 1. App freischalten, 2. im selben Browser hinzufügen
  let c = cookieFrom(await gateway(req(`/s/${a.token}`)));
  const r2 = await gateway(req("/unlock", { ...form(b.token), cookie: c }));
  c = cookieFrom(r2);
  await gateway(req("/", { cookie: c }));
  assert.equal(seen.at(-1), 5002, "zuletzt eingegebene App ist aktiv");
  const canvas = await (await gateway(req("/_share", { cookie: c }))).text();
  assert.ok(canvas.includes("a · PR #1") && canvas.includes("b · PR #2"));
  // wechseln
  const idA = state.shares.find((x) => x.repo === "o/a")!.id;
  const sw = await gateway(req("/_share/select", { method: "POST", body: new URLSearchParams({ id: idA }), cookie: c, headers: { "content-type": "application/x-www-form-urlencoded" } }));
  c = cookieFrom(sw);
  await gateway(req("/", { cookie: c }));
  assert.equal(seen.at(-1), 5001);
  // ohne Freischaltung ist das Canvas nicht erreichbar
  assert.equal((await gateway(req("/_share"))).status, 404);
  // eine widerrufene Freigabe fällt heraus
  state = revokeShare(state, idA);
  await gateway(req("/", { cookie: c }));
  assert.equal(seen.at(-1), 5002);
});

test("Neuer Code für dieselbe App ersetzt den alten, bis zu 10 Apps", async () => {
  let state: ShareState = emptyState();
  const gateway = createGateway({ get: () => state, set: (s) => { state = s; }, port: async () => 5001, now: () => NOW, fetch: (async () => new Response("ok")) as any });
  const mk = (repo: string, issue: number) => { const r = createShare(state, { repo, issue, hours: 24, now: NOW }); state = r.state; return r.token; };
  let c = cookieFrom(await gateway(req(`/s/${mk("o/a", 1)}`)));
  c = cookieFrom(await gateway(req(`/s/${mk("o/a", 1)}`, { cookie: c })));
  assert.equal(c.split(",").length, 1, "gleiche App belegt nur einen Platz");
  for (let i = 2; i <= 12; i++) c = cookieFrom(await gateway(req(`/s/${mk("o/a", i)}`, { cookie: c })));
  assert.equal(c.split(",").length, 10, "höchstens 10");
});

test("Gateway: die App sieht den Host des Browsers (Origin-Prüfung der App)", async () => {
  const t = setup(); const token = t.make();
  const c = cookieFrom(await t.gateway(req(`/s/${token}`)));
  await t.gateway(new Request("https://x.ts.net:8443/api/admin/login", { method: "POST", body: "x", headers: { cookie: c, host: "x.ts.net:8443", origin: "https://x.ts.net:8443" } }));
  const h = t.calls.at(-1)!.init.headers as Headers;
  assert.equal(h.get("host"), "x.ts.net:8443");
  assert.equal(h.get("x-forwarded-host"), "x.ts.net:8443");
  assert.equal(h.get("origin"), "https://x.ts.net:8443");
});

test("Gateway: konfigurierter öffentlicher Host hat Vorrang vor dem Host-Header", async () => {
  let state: ShareState = emptyState(); const calls: Headers[] = [];
  const gw = createGateway({ get: () => state, set: (x) => { state = x; }, port: async () => 5001, now: () => NOW, publicHost: "pub.ts.net:8443",
    fetch: (async (_u: string, init: RequestInit) => { calls.push(init.headers as Headers); return new Response("ok"); }) as any });
  const m = createShare(state, { repo: "o/r", issue: 1, hours: 1, now: NOW }); state = m.state;
  const c = cookieFrom(await gw(req(`/s/${m.token}`)));
  await gw(new Request("https://x/api", { method: "POST", body: "x", headers: { cookie: c, host: "127.0.0.1:8790", origin: "https://pub.ts.net:8443" } }));
  assert.equal(calls[0].get("host"), "pub.ts.net:8443");
  assert.equal(calls[0].get("x-forwarded-host"), "pub.ts.net:8443");
});
