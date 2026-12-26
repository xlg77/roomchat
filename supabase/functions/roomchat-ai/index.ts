import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const publicKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY") || "";
const geminiKey = Deno.env.get("GEMINI_API_KEY") || "";
const aiKeys = [geminiKey, Deno.env.get("GEMINI_API_KEY_2") || "", Deno.env.get("GEMINI_API_KEY_3") || "", Deno.env.get("GEMINI_API_KEY_4") || ""];
const model = "gemini-3.8-flash";
const allowedOrigins = new Set([
  "https://xlg77.github.io",
  "http://localhost:5500",
  "http://localhost:8080",
  "http://127.0.0.1:5500",
  "http://127.0.0.1:8080",
]);
const admin = createClient(supabaseUrl, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const encoder = new TextEncoder();

function responseHeaders(origin: string | null) {
  return {
    "Access-Control-Allow-Origin": origin && allowedOrigins.has(origin) ? origin : "https://xlg77.github.io",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
}
function json(body: unknown, status = 200, origin: string | null = null) {
  return new Response(JSON.stringify(body), { status, headers: responseHeaders(origin) });
}
function sha256(value: string): Promise<string> {
  return crypto.subtle.digest("SHA-256", encoder.encode(value)).then((bytes) =>
    [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")
  );
}
async function hmac(value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(serviceKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function consumeLimit(keyHash: string, limit: number): Promise<boolean> {
  const { data, error } = await admin.rpc("roomchat_consume_rate_limit", {
    p_key_hash: keyHash,
    p_bucket: "ai_chat",
    p_limit: limit,
    p_window_seconds: 600,
  });
  if (error) throw error;
  return data === true;
}
type Identity = { userId: string | null; guestSessionId: string | null; guestTokenHash: string | null; nickname: string };
async function identify(request: Request, input: Record<string, unknown>): Promise<Identity | null> {
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/iu, "") || "";
  if (bearer && bearer !== publicKey) {
    const { data, error } = await admin.auth.getUser(bearer);
    if (!error && data.user) {
      if (input.action === "room_reply") {
        return { userId: data.user.id, guestSessionId: null, guestTokenHash: null, nickname: "" };
      }
      const { data: profile } = await admin.from("roomchat_profiles")
        .select("nickname").eq("id", data.user.id).maybeSingle();
      if (!profile?.nickname) return null;
      return { userId: data.user.id, guestSessionId: null, guestTokenHash: null, nickname: profile.nickname };
    }
  }

  const sessionId = typeof input.guestSessionId === "string" ? input.guestSessionId : "";
  const token = typeof input.guestToken === "string" ? input.guestToken : "";
  if (!/^[0-9a-f-]{36}$/iu.test(sessionId) || token.length < 32 || token.length > 160) return null;
  const { data: nickname, error } = await admin.rpc("roomchat_refresh_guest", {
    p_guest_session_id: sessionId,
    p_guest_token: token,
  });
  if (error || typeof nickname !== "string" || !nickname) return null;
  return {
    userId: null,
    guestSessionId: sessionId,
    guestTokenHash: await sha256(token),
    nickname,
  };
}
function ownerQuery(query: any, identity: Identity) {
  return identity.userId
    ? query.eq("user_id", identity.userId)
    : query.eq("guest_session_id", identity.guestSessionId).eq("guest_token_sha256", identity.guestTokenHash);
}
function validUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}
type AIMessage = { role: "user" | "model"; content: string };
const systemPrompt = "You are RoomChat AI, the helpful assistant inside RoomChat. Reply in the user's language. Be clear, friendly, and age-appropriate. Do not claim to have performed actions you did not perform.";
async function callGeminiWithFallback(
  messages: AIMessage[],
  streaming = false,
  hooks: { setAbort?: (controller: AbortController) => void; isCancelled?: () => boolean; onAttempt?: (attempt: number) => void } = {},
): Promise<{ reply: string; attempt: number }> {
  for (let index = 0; index < aiKeys.length; index++) {
    const key = aiKeys[index];
    const attempt = index + 1;
    if (!key) {
      console.warn("RoomChat AI provider skipped", JSON.stringify({ attempt, reason: "MISSING_KEY" }));
      continue;
    }
    if (hooks.isCancelled?.()) throw new Error("STREAM_CANCELLED");
    hooks.onAttempt?.(attempt);
    const controller = new AbortController();
    hooks.setAbort?.(controller);
    const timeoutId = setTimeout(() => controller.abort(), 55000);
    try {
      const endpoint = streaming
        ? `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`
        : `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: messages.map((message) => ({ role: message.role, parts: [{ text: message.content }] })),
          generationConfig: { temperature: 0.7, maxOutputTokens: 1200 },
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = (await response.text()).slice(0, 1600);
        console.error("RoomChat AI provider failed", JSON.stringify({ attempt, status: response.status, statusText: response.statusText, body }));
        continue;
      }
      let reply = "";
      if (streaming) {
        const raw = await response.text();
        for (const line of raw.split(/\r?\n/u)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const chunk = JSON.parse(payload);
            reply += (chunk.candidates?.[0]?.content?.parts || [])
              .map((part: Record<string, unknown>) => typeof part.text === "string" ? part.text : "")
              .join("");
          } catch { /* ignore non-JSON SSE lines */ }
        }
      } else {
        const result = await response.json();
        reply = (result.candidates?.[0]?.content?.parts || [])
          .filter((part: Record<string, unknown>) => typeof part.text === "string")
          .map((part: Record<string, unknown>) => part.text as string)
          .join("\n");
      }
      reply = reply.trim();
      if (!reply) {
        console.error("RoomChat AI provider returned empty reply", JSON.stringify({ attempt }));
        continue;
      }
      console.info("RoomChat AI provider succeeded", JSON.stringify({ attempt, streaming }));
      return { reply: reply.slice(0, 12000), attempt };
    } catch (error) {
      if (hooks.isCancelled?.()) throw new Error("STREAM_CANCELLED");
      console.error("RoomChat AI provider attempt failed", JSON.stringify({
        attempt,
        category: controller.signal.aborted ? "TIMEOUT" : "NETWORK_ERROR",
        errorName: error instanceof Error ? error.name : "unknown",
      }));
    } finally {
      clearTimeout(timeoutId);
    }
  }
  throw new Error("ALL_AI_PROVIDERS_FAILED");
}
async function generateReply(messages: AIMessage[]): Promise<string> {
  return (await callGeminiWithFallback(messages, false)).reply;
}
async function enforceRateLimit(identity: Identity, request: Request) {
  const identityKey = identity.userId
    ? await sha256("user:" + identity.userId)
    : identity.guestTokenHash!;
  if (!await consumeLimit(identityKey, 20)) return false;
  const ip = request.headers.get("cf-connecting-ip")?.trim() || "unknown-client";
  if (!await consumeLimit(await hmac("ip:" + ip), 60)) return false;
  return true;
}

async function handleDiagnostics(request: Request, identity: Identity, origin: string | null) {
  if (!identity.userId) return json({ error: "관리자 계정으로 로그인해 주세요." }, 403, origin);
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\\s+/iu, "") || "";
  if (!bearer || bearer === publicKey) return json({ error: "관리자 인증이 필요해요." }, 403, origin);
  const userClient = createClient(supabaseUrl, publicKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: `Bearer ${bearer}` } },
  });
  const { data: userData, error: userError } = await userClient.auth.getUser(bearer);
  if (userError || userData.user?.id !== identity.userId) return json({ error: "계정 인증을 확인할 수 없어요." }, 401, origin);
  const { data: isAdmin, error: adminError } = await userClient.rpc("roomchat_is_admin");
  if (adminError || isAdmin !== true) return json({ error: "관리자만 진단 기능을 사용할 수 있어요." }, 403, origin);

  const checks: Array<Record<string, unknown>> = [];
  if (!geminiKey) {
    checks.push({ stage: "api_key", ok: false, category: "MISSING_KEY" });
    return json({ diagnostics: { model, checks, completedAt: new Date().toISOString() } }, 200, origin);
  }
  checks.push({ stage: "api_key", ok: true, category: "CONFIGURED" });

  const metadataStarted = Date.now();
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}`, {
      method: "GET",
      headers: { "x-goog-api-key": geminiKey },
      signal: AbortSignal.timeout(9000),
    });
    const elapsedMs = Date.now() - metadataStarted;
    checks.push({
      stage: "model_access", ok: response.ok, status: response.status, elapsedMs,
      category: response.ok ? "OK" : response.status === 401 || response.status === 403 ? "AUTH_OR_PERMISSION" : response.status === 404 ? "MODEL_NOT_FOUND" : response.status === 429 ? "RATE_LIMIT" : "UPSTREAM_ERROR",
    });
    await response.body?.cancel();
    if (!response.ok) return json({ diagnostics: { model, checks, completedAt: new Date().toISOString() } }, 200, origin);
  } catch (error) {
    checks.push({ stage: "model_access", ok: false, elapsedMs: Date.now() - metadataStarted, category: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR" });
    return json({ diagnostics: { model, checks, completedAt: new Date().toISOString() } }, 200, origin);
  }

  const generationStarted = Date.now();
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": geminiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }], generationConfig: { maxOutputTokens: 8, temperature: 0 } }),
      signal: AbortSignal.timeout(18000),
    });
    const elapsedMs = Date.now() - generationStarted;
    let result: Record<string, any> = {};
    try { result = await response.json(); } catch { /* no response body */ }
    const hasText = Boolean(result.candidates?.[0]?.content?.parts?.some((part: any) => typeof part.text === "string" && part.text.trim()));
    checks.push({
      stage: "generate_content", ok: response.ok && hasText, status: response.status, elapsedMs,
      category: response.ok ? hasText ? "OK" : "EMPTY_RESPONSE" : response.status === 401 || response.status === 403 ? "AUTH_OR_PERMISSION" : response.status === 404 ? "MODEL_NOT_FOUND" : response.status === 429 ? "RATE_LIMIT" : "UPSTREAM_ERROR",
    });
  } catch (error) {
    checks.push({ stage: "generate_content", ok: false, elapsedMs: Date.now() - generationStarted, category: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR" });
  }
  return json({ diagnostics: { model, checks, completedAt: new Date().toISOString() } }, 200, origin);
}

async function handleList(identity: Identity, origin: string | null) {
  let query = admin.from("roomchat_ai_conversations")
    .select("id,title,updated_at").order("updated_at", { ascending: false }).limit(30);
  query = ownerQuery(query, identity);
  const { data, error } = await query;
  if (error) throw error;
  return json({ conversations: data || [] }, 200, origin);
}
async function handleLoad(identity: Identity, conversationId: string, origin: string | null) {
  let query = admin.from("roomchat_ai_conversations")
    .select("id,title,messages,updated_at").eq("id", conversationId).maybeSingle();
  query = ownerQuery(query, identity);
  const { data, error } = await query;
  if (error) throw error;
  if (!data) return json({ error: "대화를 찾을 수 없어요." }, 404, origin);
  return json({ conversation: data }, 200, origin);
}
async function handleChat(identity: Identity, input: Record<string, unknown>, origin: string | null) {
  const prompt = typeof input.message === "string" ? input.message.trim() : "";
  if (!prompt || prompt.length > 4000) return json({ error: "질문은 1~4000자로 입력해 주세요." }, 400, origin);
  let conversationId = validUuid(input.conversationId) ? input.conversationId : null;
  let existing: Record<string, any> | null = null;

  if (conversationId) {
    let query = admin.from("roomchat_ai_conversations")
      .select("id,title,messages").eq("id", conversationId).maybeSingle();
    query = ownerQuery(query, identity);
    const { data, error } = await query;
    if (error) throw error;
    if (!data) return json({ error: "대화를 찾을 수 없어요. 새 대화를 시작해 주세요." }, 404, origin);
    existing = data;
  }

  const prior = Array.isArray(existing?.messages)
    ? existing!.messages.filter((m: any) =>
      m && (m.role === "user" || m.role === "model") && typeof m.content === "string"
    ).slice(-100)
    : [];
  const context = [...prior.slice(-10), { role: "user" as const, content: prompt }];
  const reply = await generateReply(context);
  const saved = [...prior, { role: "user", content: prompt }, { role: "model", content: reply }].slice(-100);
  const title = existing?.title || prompt.replace(/\s+/gu, " ").slice(0, 72) || "새 AI 대화";
  const values = {
    title,
    messages: saved,
    updated_at: new Date().toISOString(),
  };

  if (conversationId) {
    let query = admin.from("roomchat_ai_conversations").update(values).eq("id", conversationId);
    query = ownerQuery(query, identity);
    const { error } = await query;
    if (error) throw error;
  } else {
    const row = {
      ...values,
      ...(identity.userId
        ? { user_id: identity.userId, guest_session_id: null, guest_token_sha256: null }
        : { user_id: null, guest_session_id: identity.guestSessionId, guest_token_sha256: identity.guestTokenHash }),
    };
    const { data, error } = await admin.from("roomchat_ai_conversations")
      .insert(row).select("id").single();
    if (error) throw error;
    conversationId = data.id;
  }
  return json({ reply, conversationId, title }, 200, origin);
}
async function handleRoomReplyStream(
  identity: Identity,
  input: Record<string, unknown>,
  origin: string | null,
  timing: { requestStartedAt: number; identityCompletedAt: number; rateLimitCompletedAt: number },
) {
  const roomId = input.roomId;
  const prompt = typeof input.message === "string" ? input.message.trim() : "";
  if (!validUuid(roomId) || !prompt || prompt.length > 2000) {
    return json({ error: "채팅방 또는 질문 형식이 올바르지 않아요." }, 400, origin);
  }

  // These checks are independent, so run them together instead of serial DB round trips.
  const roomCheckStartedAt = performance.now();
  const [roomResult, accessResult] = await Promise.all([
    admin.from("rooms").select("id,name,is_featured").eq("id", roomId).maybeSingle(),
    admin.rpc("roomchat_ai_room_access", {
      p_room_id: roomId,
      p_user_id: identity.userId,
      p_guest_session_id: identity.guestSessionId,
    }),
  ]);
  const roomCheckMs = performance.now() - roomCheckStartedAt;
  if (roomResult.error) throw roomResult.error;
  if (accessResult.error) throw accessResult.error;
  const room = roomResult.data;
  if (!room || (room.is_featured && room.name === "설명 방")) {
    return json({ error: "이 채팅방에서는 AI를 사용할 수 없어요." }, 404, origin);
  }
  if (accessResult.data !== true) return json({ error: "이 채팅방에서 AI를 사용할 권한이 없어요." }, 403, origin);

  let cancelStream: (() => void) | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let streamClosed = false;
      let upstreamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let upstreamAbort: AbortController | null = null;

      const clearHeartbeat = () => {
        if (heartbeatTimer !== null) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
      };
      const closeStream = () => {
        clearHeartbeat();
        if (streamClosed) return;
        streamClosed = true;
        try { controller.close(); } catch { /* downstream already disconnected */ }
      };
      cancelStream = () => {
        clearHeartbeat();
        streamClosed = true;
        try { upstreamAbort?.abort(); } catch { /* already aborted */ }
        void upstreamReader?.cancel().catch(() => {});
      };
      const send = (event: Record<string, unknown>): boolean => {
        if (streamClosed) return false;
        try {
          controller.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\n\n"));
          return true;
        } catch {
          streamClosed = true;
          clearHeartbeat();
          try { upstreamAbort?.abort(); } catch { /* already aborted */ }
          void upstreamReader?.cancel().catch(() => {});
          return false;
        }
      };

      void (async () => {
        const geminiStartedAt = performance.now();
        let firstTokenMs: number | null = null;
        let deltaCount = 0;
        let lastDeltaAt: number | null = null;
        let maxDeltaGapMs = 0;
        let reply = "";
        send({ type: "stage", stage: "generation" });
        // Buffer each attempt until it fully succeeds, preventing partial duplicate answers.
        heartbeatTimer = setInterval(() => {
          if (!send({ type: "heartbeat", elapsedMs: Math.round(performance.now() - geminiStartedAt) })) clearHeartbeat();
        }, 900);
        const generated = await callGeminiWithFallback(
          [{ role: "user", content: prompt }],
          true,
          {
            setAbort: (controller) => { upstreamAbort = controller; },
            isCancelled: () => streamClosed,
            onAttempt: (attempt) => send({ type: "stage", stage: attempt === 1 ? "generation" : "fallback", attempt }),
          },
        );
        if (streamClosed) return;
        reply = generated.reply;
        firstTokenMs = performance.now() - geminiStartedAt;
        // Send the chosen answer in deltas only after one key has completed successfully.
        for (let offset = 0; offset < reply.length; offset += 36) {
          if (streamClosed) return;
          const delta = reply.slice(offset, offset + 36);
          const now = performance.now();
          if (lastDeltaAt !== null) maxDeltaGapMs = Math.max(maxDeltaGapMs, now - lastDeltaAt);
          lastDeltaAt = now;
          deltaCount += 1;
          send({ type: "delta", text: delta, index: deltaCount });
        }
        const geminiMs = performance.now() - geminiStartedAt;
        clearHeartbeat();
        if (streamClosed) return;

        const saveStartedAt = performance.now();
        const { data: message, error: insertError } = await admin.from("messages").insert({
          room_id: roomId,
          nickname: "RoomChat AI",
          content: reply.slice(0, 2000),
          user_id: null,
          guest_session_id: null,
          is_verified: false,
        }).select("id,room_id,nickname,content,image_path,created_at,user_id,guest_session_id,is_verified,edited_at,reply_to").single();
        if (insertError) throw insertError;
        const saveMs = performance.now() - saveStartedAt;
        const metrics = {
          authMs: Math.round(timing.identityCompletedAt - timing.requestStartedAt),
          rateLimitMs: Math.round(timing.rateLimitCompletedAt - timing.identityCompletedAt),
          roomCheckMs: Math.round(roomCheckMs),
          firstTokenMs: firstTokenMs === null ? null : Math.round(firstTokenMs),
          deltaCount,
          maxDeltaGapMs: Math.round(maxDeltaGapMs),
          geminiMs: Math.round(geminiMs),
          saveMs: Math.round(saveMs),
          totalMs: Math.round(performance.now() - timing.requestStartedAt),
        };
        console.info("RoomChat AI timing", JSON.stringify(metrics));
        send({ type: "done", message, metrics });
        closeStream();
      })().catch((error) => {
        clearHeartbeat();
        const code = error instanceof Error ? error.message : "UNKNOWN";
        console.error("RoomChat AI stream failed:", code);
        const upstreamStatus = code.startsWith("GEMINI_UPSTREAM_") ? code.slice("GEMINI_UPSTREAM_".length) : "";
        const message = code === "ALL_AI_PROVIDERS_FAILED"
          ? "잠시 후 이용해주십시오."
          : code === "GEMINI_RATE_LIMIT"
          ? "Gemini 요청 한도에 도달했어요. 잠시 후 다시 시도해 주세요."
          : code === "GEMINI_AUTH"
            ? "Gemini API 인증에 실패했어요. Supabase Secrets의 키와 API 권한을 확인해 주세요."
            : code === "GEMINI_MODEL"
              ? "Gemini 모델을 찾을 수 없어요. 설정된 모델 이름과 사용 권한을 확인해야 해요."
              : code === "GEMINI_BAD_REQUEST"
                ? "Gemini가 요청 형식을 거부했어요. 모델 설정이나 요청 형식을 확인해야 해요."
                : code === "GEMINI_TIMEOUT"
                  ? "Gemini 응답이 늦어 요청 시간이 초과됐어요. 잠시 후 다시 시도해 주세요."
                  : code === "GEMINI_EMPTY"
                    ? "Gemini가 답변을 반환하지 않았어요. 다시 시도해 주세요."
                    : code === "GEMINI_NETWORK"
                      ? "Gemini 서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요."
                      : upstreamStatus
                        ? `Gemini 서버 오류(HTTP ${upstreamStatus})가 발생했어요. 서버 로그에서 원인을 확인할 수 있어요.`
                        : "AI 요청을 처리하지 못했어요. 서버 로그에서 구체적인 원인을 확인해야 해요.";
        send({ type: "error", error: message });
        closeStream();
      });
    },
    cancel() {
      // The browser left the stream: stop Gemini work and release the reader.
      cancelStream?.();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      ...responseHeaders(origin),
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

async function handleRoomReply(identity: Identity, input: Record<string, unknown>, origin: string | null) {
  const roomId = input.roomId;
  const prompt = typeof input.message === "string" ? input.message.trim() : "";
  if (!validUuid(roomId) || !prompt || prompt.length > 2000) {
    return json({ error: "채팅방 또는 질문 형식이 올바르지 않아요." }, 400, origin);
  }
  const { data: room, error: roomError } = await admin.from("rooms")
    .select("id,name,is_featured").eq("id", roomId).maybeSingle();
  if (roomError) throw roomError;
  if (!room || (room.is_featured && room.name === "설명 방")) {
    return json({ error: "이 채팅방에서는 AI를 사용할 수 없어요." }, 404, origin);
  }
  const { data: allowed, error: accessError } = await admin.rpc("roomchat_ai_room_access", {
    p_room_id: roomId,
    p_user_id: identity.userId,
    p_guest_session_id: identity.guestSessionId,
  });
  if (accessError) throw accessError;
  if (allowed !== true) return json({ error: "이 채팅방에서 AI를 사용할 권한이 없어요." }, 403, origin);
  const reply = await generateReply([{ role: "user", content: prompt }]);
  const { data: message, error: insertError } = await admin.from("messages").insert({
    room_id: roomId,
    nickname: "RoomChat AI",
    content: reply.slice(0, 2000),
    user_id: null,
    guest_session_id: null,
    is_verified: false,
  }).select("id,room_id,nickname,content,image_path,created_at,user_id,guest_session_id,is_verified,edited_at,reply_to").single();
  if (insertError) throw insertError;
  return json({ reply, message }, 200, origin);
}

Deno.serve(async (request: Request) => {
  const requestStartedAt = performance.now();
  const origin = request.headers.get("origin");
  const headers = responseHeaders(origin);
  if (request.method === "OPTIONS") return new Response("ok", { headers });
  if (origin && !allowedOrigins.has(origin)) return json({ error: "허용되지 않은 사이트에서 요청했어요." }, 403, origin);
  if (request.method !== "POST") return json({ error: "POST 요청만 지원해요." }, 405, origin);

  let input: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > 30000) return json({ error: "요청이 너무 커요. 새 대화를 시작해 주세요." }, 413, origin);
    input = JSON.parse(raw);
  } catch {
    return json({ error: "요청 내용을 읽을 수 없어요." }, 400, origin);
  }
  const identity = await identify(request, input);
  const identityCompletedAt = performance.now();
  if (!identity) return json({ error: "로그인 또는 게스트 세션을 확인할 수 없어요. 새로고침 후 다시 시도해 주세요." }, 401, origin);
  try {
    const action = input.action;
    if (action === "diagnostics") return await handleDiagnostics(request, identity, origin);
    if (action === "list") return await handleList(identity, origin);
    if (action === "load") {
      if (!validUuid(input.conversationId)) return json({ error: "대화 ID가 올바르지 않아요." }, 400, origin);
      return await handleLoad(identity, input.conversationId, origin);
    }
    if (action !== "chat" && action !== "room_reply") {
      return json({ error: "요청 유형을 확인해 주세요." }, 400, origin);
    }
    const rateLimitAllowed = await enforceRateLimit(identity, request);
    const rateLimitCompletedAt = performance.now();
    if (!rateLimitAllowed) {
      return json({ error: "AI 사용량이 잠시 한도에 도달했어요. 10분 뒤 다시 시도해 주세요." }, 429, origin);
    }
    if (!aiKeys.some((key) => Boolean(key))) return json({ error: "잠시 후 이용해주십시오." }, 503, origin);
    if (action === "chat") return await handleChat(identity, input, origin);
    return await handleRoomReplyStream(identity, input, origin, { requestStartedAt, identityCompletedAt, rateLimitCompletedAt });
  } catch (error) {
    const code = error instanceof Error ? error.message : "UNKNOWN";
    console.error("RoomChat AI request failed:", code);
    const message = code === "ALL_AI_PROVIDERS_FAILED"
      ? "잠시 후 이용해주십시오."
      : code === "MISSING_GEMINI_KEY"
      ? "Gemini API 키가 서버에 등록되지 않았어요."
      : code === "GEMINI_RATE_LIMIT"
        ? "Gemini 요청 한도에 도달했어요. 잠시 후 다시 시도해 주세요."
        : code === "GEMINI_AUTH"
          ? "Gemini API 인증에 실패했어요. Supabase Secrets의 키를 확인해 주세요."
          : code === "GEMINI_MODEL"
            ? "Gemini 3.8 Flash 모델을 사용할 수 없어요. API 접근 권한을 확인해 주세요."
            : code === "GEMINI_EMPTY"
              ? "Gemini가 답변을 반환하지 않았어요. 다시 시도해 주세요."
              : code === "GEMINI_TIMEOUT"
                ? "Gemini 응답이 늦어 요청 시간이 초과됐어요. 잠시 후 다시 시도해 주세요."
                : code === "GEMINI_UPSTREAM"
                  ? "Gemini 서버에서 오류가 발생했어요. 잠시 후 다시 시도해 주세요."
                  : "AI 요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.";
    return json({ error: message }, code === "GEMINI_RATE_LIMIT" ? 429 : code === "GEMINI_TIMEOUT" ? 504 : 502, origin);
  }
});

