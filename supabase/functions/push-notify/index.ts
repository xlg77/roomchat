// Called only by the database trigger (x-push-secret). Deploy with verify_jwt = false.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.121.0";
import webpush from "npm:web-push@3.6.7";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function config() {
  let { data } = await db.rpc("roomchat_push_config");
  if (!data?.[0]?.public_key) {
    const keys = webpush.generateVAPIDKeys();
    ({ data } = await db.rpc("roomchat_push_config", { p_public: keys.publicKey, p_private: keys.privateKey }));
  }
  return data![0];
}

Deno.serve(async (req: Request) => {
  const cfg = await config();
  if (req.headers.get("x-push-secret") !== cfg.secret) return new Response("forbidden", { status: 403 });
  const { kind, id } = await req.json();
  let targets: string[] = [], title = "", body = "", url = "/roomchat/", sender = "";

  if (kind === "roomchat_dms") {
    const { data: dm } = await db.from("roomchat_dms").select("sender,recipient,content").eq("id", id).maybeSingle();
    if (!dm) return new Response("ok");
    const { data: p } = await db.from("roomchat_profiles").select("nickname").eq("id", dm.sender).maybeSingle();
    targets = [dm.recipient]; sender = dm.sender;
    title = `${p?.nickname ?? "친구"} · DM`; body = dm.content; url = "/roomchat/friends";
  } else {
    const { data: m } = await db.from("messages").select("user_id,nickname,content").eq("id", id).maybeSingle();
    if (!m?.content) return new Response("ok");
    const { data: subs } = await db.from("roomchat_push_subscriptions").select("user_id");
    const ids = [...new Set((subs ?? []).map((s) => s.user_id))];
    const { data: profiles } = await db.from("roomchat_profiles").select("id,nickname").in("id", ids);
    const text = m.content.toLowerCase() + " ";
    targets = (profiles ?? []).filter((p) => p.id !== m.user_id && text.includes(`@${p.nickname.toLowerCase()} `)).map((p) => p.id);
    sender = m.user_id ?? ""; title = `${m.nickname}님이 회원님을 언급했어요`; body = m.content;
  }
  if (!targets.length) return new Response("ok");
  if (sender) {
    const { data: blocks } = await db.from("roomchat_blocks").select("blocker").eq("blocked", sender).in("blocker", targets);
    targets = targets.filter((t) => !blocks?.some((b) => b.blocker === t));
  }
  const { data: list } = await db.from("roomchat_push_subscriptions").select("*").in("user_id", targets);
  webpush.setVapidDetails("https://xlg77.github.io/roomchat/", cfg.public_key, cfg.private_key);
  await Promise.all((list ?? []).map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title, body: body.slice(0, 120), url }), { TTL: 86400, urgency: "high" });
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) await db.from("roomchat_push_subscriptions").delete().eq("endpoint", s.endpoint);
    }
  }));
  return new Response("ok");
});
