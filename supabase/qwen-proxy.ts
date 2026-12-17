// 特牛 WMS · 千问代理（Supabase Edge Function，函数名 qwen）
// 作用：把千问 key 藏在服务端，网页只调用本函数；同时兼容 Token Plan / 按量付费两种密钥与多地域端点。
// 部署：Supabase 控制台 → Edge Functions → 选择函数 qwen → Code 粘贴本文件 → Deploy updates
// 注意：函数 Settings 里 “Verify JWT with legacy secret” 必须关闭，否则网页调用会被网关拦成 401。
// 必填 Secret：QWEN_API_KEY（也兼容名为 qwen 的旧 Secret）
// 可选 Secret：QWEN_BASE_URL（自定义接入点，例如 https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1）

const KEY = (Deno.env.get("QWEN_API_KEY") ?? Deno.env.get("qwen") ?? "").trim();
const BASES = [
  ...((Deno.env.get("QWEN_BASE_URL") ?? "").trim()
    ? [(Deno.env.get("QWEN_BASE_URL") ?? "").trim().replace(/\/$/, "")]
    : []),
  "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
  "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
];
// 老模型名 → 现可用模型名，保证前端不改也能用
const MAP = {
  "qwen-plus": "qwen3.7-plus",
  "qwen-max": "qwen3.7-max",
  "qwen-turbo": "qwen3.6-flash",
  "qwen-vl-max": "qwen4-max",
  "qwen-vl-plus": "qwen4-max",
  "qwen-vl": "qwen4-max",
};
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const hits = new Map<string, number>();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return Response.json({ error: "只支持 POST" }, { status: 405, headers: CORS });
  if (!KEY) return Response.json({ error: "服务端未配置 QWEN_API_KEY" }, { status: 500, headers: CORS });

  const ip = req.headers.get("x-forwarded-for")?.split(",")[0] ?? "x";
  const n = (hits.get(ip) ?? 0) + 1;
  hits.set(ip, n);
  if (n > 500) return Response.json({ error: "调用太频繁，请稍后再试" }, { status: 429, headers: CORS });

  const b = await req.json().catch(() => null);
  if (!b || !Array.isArray(b.messages) || !b.messages.length)
    return Response.json({ error: "messages 不能为空" }, { status: 400, headers: CORS });

  let model = String(b.model ?? "qwen3.7-plus");
  model = MAP[model] ?? model;
  if (!/^[A-Za-z0-9._-]{1,48}$/.test(model))
    return Response.json({ error: "模型名不合法" }, { status: 400, headers: CORS });

  const hasImg = JSON.stringify(b.messages).includes("image_url");
  if (hasImg && !/qwen4|vl|omni/i.test(model)) model = "qwen4-max";

  const payload = JSON.stringify({ model, messages: b.messages, temperature: 0.2, max_tokens: 2000 });
  let last = "";
  for (const base of BASES) {
    let r;
    try {
      r = await fetch(base + "/chat/completions", {
        method: "POST",
        headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
        body: payload,
        signal: AbortSignal.timeout(55000),
      });
    } catch (e) {
      last = String(e).slice(0, 200);
      continue;
    }
    const t = await r.text();
    if (r.ok) {
      try {
        const j = JSON.parse(t);
        return Response.json({ content: j.choices?.[0]?.message?.content ?? "", base, model }, { headers: CORS });
      } catch {
        last = "上游返回非 JSON";
        continue;
      }
    }
    last = t.slice(0, 300);
    if (r.status === 401 || r.status === 403 || r.status === 404) continue;
    return Response.json({ error: "千问返回错误 " + r.status + "：" + last }, { status: r.status, headers: CORS });
  }
  return Response.json({ error: "所有接入点都不通：" + last }, { status: 401, headers: CORS });
});
