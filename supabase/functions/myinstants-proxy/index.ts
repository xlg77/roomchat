import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const API_BASE = "https://myinstants-api.vercel.app";
const SITE_BASE = "https://www.myinstants.com";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Max-Age": "86400",
};

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders },
  });
}

function decodeHtml(value: string) {
  return value.replace(/&amp;/g, "&").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)));
}
function stripTags(value: string) {
  return decodeHtml(value.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ").trim();
}
function parseSoundPage(html: string) {
  const links: { id: string; title: string; url: string }[] = [];
  const linkRe = /<a\b[^>]*href=["']([^"']*\/instant\/[^"'#?]+\/?(?:\?[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(linkRe)) {
    const href = decodeHtml(match[1]);
    const title = stripTags(match[2]);
    if (!title || /^(Image:|Add |Added to favorites|Copied!|Share )/i.test(title)) continue;
    const absolute = href.startsWith("http") ? href : new URL(href, SITE_BASE).toString();
    const id = absolute.split("/instant/")[1]?.replace(/\/$/, "") || absolute;
    if (!links.some((x) => x.url === absolute)) links.push({ id, title, url: absolute });
  }
  const mp3s = [...html.matchAll(/(?:https?:\\?\/\\?\/www\.myinstants\.com)?\\?\/media\\?\/sounds\\?\/[^"'\s<>\\]+?\.mp3/gi)]
    .map((m) => decodeHtml(m[0].replace(/\\\//g, "/")))
    .map((u) => u.startsWith("http") ? u : SITE_BASE + (u.startsWith("/") ? u : "/" + u));
  const uniqueMp3s = [...new Set(mp3s)];
  return links.map((item, i) => ({ ...item, mp3: uniqueMp3s[i] || "" })).filter((x) => x.mp3);
}
async function fetchOfficial(endpoint: string, q: string) {
  let path: string;
  if (endpoint === "search") path = "/en/search/?name=" + encodeURIComponent(q);
  else if (endpoint === "recent") path = "/en/recent/";
  else if (endpoint === "best") path = "/en/best_of_all_time/us/";
  else path = "/en/index/us/";
  const response = await fetch(SITE_BASE + path, {
    headers: { "Accept": "text/html", "User-Agent": "Mozilla/5.0 (compatible; RoomChatSoundboard/1.0)" },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("MyInstants website returned HTTP " + response.status);
  const html = await response.text();
  const data = parseSoundPage(html);
  if (!data.length) throw new Error("MyInstants page loaded, but no playable MP3 links were found");
  return { status: 200, author: "MyInstants website fallback", data: data.slice(0, 40) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "GET") return json({ message: "Method not allowed" }, 405);
  const incoming = new URL(req.url);
  const endpoint = incoming.searchParams.get("endpoint") || "trending";
  const allowed = new Set(["search", "trending", "recent", "best"]);
  if (!allowed.has(endpoint)) return json({ message: "Unsupported endpoint" }, 400);
  const q = (incoming.searchParams.get("q") || "").trim().slice(0, 100);
  if ((endpoint === "search" || endpoint === "trending" || endpoint === "best") && !q) return json({ message: "Missing query parameter q" }, 400);

  const upstream = new URL(API_BASE + "/" + endpoint);
  if (q) upstream.searchParams.set("q", q);
  let upstreamError = "unknown";
  try {
    const response = await fetch(upstream.toString(), {
      headers: { "Accept": "application/json", "User-Agent": "RoomChat-Soundboard/1.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) {
      const payload = await response.json();
      if (payload?.status && Number(payload.status) >= 400) throw new Error(payload.message || "upstream API error");
      const data = Array.isArray(payload?.data) ? payload.data : [];
      if (data.length) return json(payload, 200, { "Cache-Control": "public, max-age=20, s-maxage=30" });
      upstreamError = "API returned no results";
    } else {
      upstreamError = "MyInstants API returned HTTP " + response.status;
    }
  } catch (error) {
    upstreamError = error instanceof Error ? error.message : "API request failed";
  }

  try {
    const fallback = await fetchOfficial(endpoint, q);
    return json({ ...fallback, fallback: true, notice: "Using official MyInstants website because the third-party API is unavailable." }, 200, { "Cache-Control": "public, max-age=20, s-maxage=30" });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "official site fallback failed";
    return json({ message: "Both sound sources failed", api_error: upstreamError, website_error: detail }, 502);
  }
});
