// 検索健康診断 — Shopify ストアの日本語検索を自動テストする Edge Function
// POST {action:"scan", url}  -> 診断結果
// POST {action:"signup", email, domain, scan_id} -> 無料トライアル申込
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const UA = "Mozilla/5.0 (compatible; KensakuShindan/1.0; +search health check)";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

type Product = { handle: string; title: string; variants?: { sku?: string | null }[] };
type Test = { type: string; label: string; control: string; variant: string };

function normalizeOrigin(input: string): string | null {
  let s = (input || "").trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (!/\./.test(u.hostname) || /^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(u.hostname)) return null;
    return "https://" + u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

async function get(url: string, ms = 12000): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, {
      signal: ctl.signal,
      redirect: "follow",
      headers: { "User-Agent": UA, "Accept-Language": "ja,en;q=0.5" },
    });
  } finally {
    clearTimeout(t);
  }
}

const unesc = (s: string) => s.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&ndash;/g, "–").replace(/&mdash;/g, "—").replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, "&").trim();
const kata2hira = (s: string) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const half2full = (s: string) => s.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));

function buildTests(products: Product[]): Test[] {
  const titles = products.map((p) => p.title || "");
  const count = (re: RegExp) => {
    const c = new Map<string, number>();
    for (const t of titles) for (const w of new Set(t.match(re) || [])) c.set(w, (c.get(w) || 0) + 1);
    // 商品数の 1〜25% に出てくる語 = 具体的すぎず、全商品にも当たらない語
    const max = Math.max(2, Math.floor(titles.length * 0.25));
    return [...c.entries()].filter(([, n]) => n >= 1 && n <= max).sort((a, b) => b[1] - a[1]).map(([w]) => w);
  };
  const tests: Test[] = [];
  const STOP = /^(キャンペーン|サンプル|オンライン|ラッピング|ポイント|プレゼント|ショップ|ストア|クーポン|サイズ|カラー|タイプ|オリジナル|シリーズ|アイテム|プレミアム|スペシャル|リミテッド|ノベルティ|パッケージ|メッセージ|カード|ギフトカード|セール|コラボ|エディション|ホワイト|ブラック|グレー|ネイビー|ベージュ|ブラウン|ピンク|ブルー|グリーン|レッド|イエロー)$/;
  for (const k of count(/[ァ-ヴ][ァ-ヴー]{3,}/g).filter((w) => !STOP.test(w)).slice(0, 3)) {
    tests.push({ type: "kana", label: "ひらがなで検索", control: k, variant: kata2hira(k) });
  }
  const an = count(/\b[A-Za-z][A-Za-z0-9]{3,}\b/g).find((w) => !/^(https?|www)$/i.test(w));
  if (an) tests.push({ type: "width", label: "全角英数字で検索", control: an, variant: half2full(an) });
  const skus = [...new Set(products.flatMap((p) => (p.variants || []).map((v) => (v.sku || "").trim())))]
    .filter((s) => s.length <= 16 && /^[A-Za-z0-9]{1,8}-[A-Za-z0-9-]{1,10}$/.test(s) && /\d/.test(s));
  if (skus.length) {
    const s = skus[Math.floor(skus.length / 2)];
    tests.push({ type: "sku", label: "品番をハイフンなしで検索", control: s, variant: s.replace(/-/g, "") });
  }
  return tests;
}

function handlesFrom(html: string): string[] {
  const m = html.match(/<main[\s\S]*?<\/main>/i);
  const body = m ? m[0] : html;
  const out: string[] = [];
  for (const x of body.matchAll(/href="[^"]*?\/products\/([a-z0-9%\-_.]+)(?:[?#"])/gi)) {
    const h = decodeURIComponent(x[1]).toLowerCase();
    if (/\.(jpe?g|png|webp|gif|avif|svg|js|css)$/.test(h)) continue;
    if (!out.includes(h)) out.push(h);
  }
  return out;
}

const isChallenge = (html: string) => /Verifying your connection|cf-chl|challenge-platform|Just a moment\.\.\./i.test(html.slice(0, 20000));
const cleanTitle = (s: string) => unesc(s).replace(/\s+/g, " ").split(/\s*[|｜]\s*| [–—-] /)[0].trim();

async function search(origin: string, q: string): Promise<string[] | null> {
  try {
    const r = await get(`${origin}/search?type=product&options%5Bprefix%5D=last&q=${encodeURIComponent(q)}`);
    if (!r.ok) return null;
    const html = await r.text();
    if (isChallenge(html)) return null;
    return handlesFrom(html);
  } catch {
    return null;
  }
}

async function scan(rawUrl: string, given?: unknown) {
  const origin = normalizeOrigin(rawUrl);
  if (!origin) return { error: "URLの形式が正しくありません。例：shop.example.jp" };

  // 24時間以内の結果があれば再利用
  const domain = new URL(origin).hostname;
  const { data: cached } = await db.from("kensa_scans").select("id,result")
    .eq("domain", domain).gte("created_at", new Date(Date.now() - 864e5).toISOString())
    .order("created_at", { ascending: false }).limit(1);
  if (cached?.length && cached[0].result?.tests) return { ...cached[0].result, scan_id: cached[0].id, cached: true };

  let products: Product[] = [];
  let finalOrigin = origin;
  // 0) ブラウザ側で取得した商品一覧（推奨経路）
  if (Array.isArray(given)) {
    products = (given as any[]).slice(0, 300).filter((p) => p && typeof p.handle === "string" && typeof p.title === "string")
      .map((p) => ({ handle: String(p.handle).slice(0, 200), title: String(p.title).slice(0, 300),
        variants: Array.isArray(p.skus) ? p.skus.slice(0, 20).map((s: unknown) => ({ sku: String(s).slice(0, 60) })) : [] }));
  }
  // 1) Atom フィード（/collections/all.atom）
  if (!products.length) try {
    for (let page = 1; page <= 10 && products.length < 250; page++) {
      const r = await get(`${finalOrigin}/collections/all.atom?page=${page}`);
      if (page === 1) finalOrigin = new URL(r.url).origin;
      if (!r.ok) break;
      const xml = await r.text();
      const entries = xml.split(/<entry[\s>]/).slice(1);
      if (!entries.length) break;
      for (const e of entries) {
        const title = (e.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1];
        const handle = (e.match(/<link[^>]*href="[^"]*\/products\/([^"?#\/]+)"/) || e.match(/\/products\/([^"?#<\/]+)/) || [])[1];
        if (!title || !handle) continue;
        const skus = [...e.matchAll(/<s:sku>([\s\S]*?)<\/s:sku>/g)].map((m) => ({ sku: unesc(m[1]) }));
        products.push({ handle: decodeURIComponent(handle), title: unesc(title), variants: skus });
      }
      if (entries.length < 10) break;
    }
  } catch { /* noop */ }
  // 2) 予備：products.json
  if (!products.length) {
    try {
      const r = await get(`${origin}/products.json?limit=250`);
      finalOrigin = new URL(r.url).origin;
      const j = await r.json();
      products = j.products || [];
    } catch { /* noop */ }
  }
  if (!products.length) {
    return { error: "Shopifyストアの商品データを取得できませんでした。Shopifyで運営しているストアのURLかご確認ください。" };
  }

  const tests = buildTests(products);
  if (!tests.length) return { error: "テストに使える商品名が見つかりませんでした（カタカナ・英数字・品番がない商品構成です）。" };

  const baseline = new Set((await search(finalOrigin, "zzqxjvwq")) || []);
  const titleOf = new Map<string, string>(products.map((p) => [p.handle.toLowerCase(), cleanTitle(p.title)]));

  const results = await Promise.all(tests.map(async (t) => {
    const [a, b] = await Promise.all([search(finalOrigin, t.control), search(finalOrigin, t.variant)]);
    if (!a || !b) return { ...t, status: "error" as const };
    const A = a.filter((h) => !baseline.has(h));
    const B = b.filter((h) => !baseline.has(h));
    if (!A.length) return { ...t, status: "skip" as const, controlCount: 0, variantCount: B.length };
    const overlap = A.filter((h) => B.includes(h)).length;
    // 上位5件のうち、元の検索（カタカナ等）と同じ商品が何件あるか
    const need = Math.min(5, A.length);
    const hit = B.slice(0, 5).filter((h) => A.includes(h)).length;
    const pass = B.length > 0 && hit >= Math.ceil(need * 0.6);
    return {
      ...t,
      status: pass ? "pass" as const : "fail" as const,
      controlCount: A.length,
      variantCount: B.length,
      overlap,
      hit,
      need,
      controlTop: A.slice(0, 3),
      variantTop: B.slice(0, 3),
    };
  }));

  // 商品一覧に含まれない商品名は、商品ページのタイトルから補う
  const missing = [...new Set(results.flatMap((r) => [...((r as any).controlTop || []), ...((r as any).variantTop || [])])
    .filter((h: string) => !titleOf.has(h)))].slice(0, 15) as string[];
  await Promise.all(missing.map(async (h) => {
    try {
      const r = await get(`${finalOrigin}/products/${encodeURIComponent(h)}`, 8000);
      const html = await r.text();
      const t = (html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/) || html.match(/<title>([^<]+)<\/title>/) || [])[1];
      if (t && !isChallenge(html)) titleOf.set(h, cleanTitle(t));
    } catch { /* noop */ }
  }));
  for (const r of results as any[]) {
    if (r.controlTop) r.controlTop = r.controlTop.map((h: string) => titleOf.get(h) || h);
    if (r.variantTop) r.variantTop = r.variantTop.map((h: string) => titleOf.get(h) || h);
  }

  const judged = results.filter((r) => r.status === "pass" || r.status === "fail");
  if (!judged.length) {
    return { error: "検索ページを読み取れませんでした。外部の検索アプリやアクセス制限があるストアは、この診断では測定できません。", errors: results.filter((r) => r.status === "error").length, skipped: results.filter((r) => r.status === "skip").length };
  }
  const fails = judged.filter((r) => r.status === "fail").length;
  const result = {
    store: domain,
    productCount: products.length,
    tested: judged.length,
    failed: fails,
    score: Math.round(((judged.length - fails) / judged.length) * 100),
    tests: results,
    checkedAt: new Date().toISOString(),
  };
  const { data: ins } = await db.from("kensa_scans").insert({ domain, score: result.score, failed: fails, tested: judged.length, result }).select("id").single();
  return { ...result, scan_id: ins?.id ?? null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let body: Record<string, any> = {};
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }

  if (body.action === "signup") {
    const email = (body.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "メールアドレスの形式が正しくありません。" }, 400);
    const { error } = await db.from("kensa_leads").insert({
      email, domain: (body.domain || "").slice(0, 200), scan_id: body.scan_id || null, note: (body.note || "").slice(0, 500),
    });
    if (error) return json({ error: "登録に失敗しました。時間をおいて再度お試しください。" }, 500);
    return json({ ok: true });
  }

  const out = await scan(body.url || "", (body as any).products);
  return json(out, "error" in out ? 422 : 200);
});
