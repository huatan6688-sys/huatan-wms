// 特牛 WMS · 千问代理（Supabase Edge Function）
// 作用：把 QWEN_API_KEY 藏在服务端，前端只调用这个函数，永远看不到 key。
// 部署：Supabase 控制台 → Edge Functions → Deploy a new function → 名称填 qwen → 粘贴本文件 → Deploy
// 必填 Secret：QWEN_API_KEY
// 可选 Secret：QWEN_BASE_URL（默认新加坡）、QWEN_MODELS（允许的模型，逗号分隔）、QWEN_DAILY_LIMIT

const CORS_ORIGINS = [
  'https://teniu.devs.li',
  'https://huatan6688-sys.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
];

const BASE = (Deno.env.get('QWEN_BASE_URL') || 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '');
const KEY = Deno.env.get('QWEN_API_KEY') || '';
const MODELS = (Deno.env.get('QWEN_MODELS') || 'qwen-plus,qwen-max,qwen-vl-max,qwen-vl-plus,qwen4-max')
  .split(',').map(s => s.trim()).filter(Boolean);
const DAILY_LIMIT = Number(Deno.env.get('QWEN_DAILY_LIMIT') || 800); // 每个 IP 每天最多调用次数

// 单实例内存计数：够挡住误刷和脚本盗刷；重启归零，不追求精确
const hits = new Map<string, { day: string; n: number; win: number; wc: number }>();
const today = () => new Date().toISOString().slice(0, 10);

function cors(origin: string) {
  const ok = CORS_ORIGINS.includes(origin) ? origin : CORS_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': ok,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(body: unknown, status: number, origin: string) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(origin), 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function limited(ip: string): boolean {
  const d = today(), now = Math.floor(Date.now() / 60000);
  const rec = hits.get(ip) || { day: d, n: 0, win: now, wc: 0 };
  if (rec.day !== d) { rec.day = d; rec.n = 0; }
  if (rec.win !== now) { rec.win = now; rec.wc = 0; }
  rec.n++; rec.wc++;
  hits.set(ip, rec);
  if (hits.size > 5000) hits.clear();
  return rec.n > DAILY_LIMIT || rec.wc > 20; // 每天上限 + 每分钟 20 次
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin') || '';
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(origin) });
  if (req.method !== 'POST') return json({ error: '只支持 POST' }, 405, origin);
  if (!KEY) return json({ error: '服务端未配置 QWEN_API_KEY' }, 500, origin);

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
  if (limited(ip)) return json({ error: '调用太频繁，请稍后再试' }, 429, origin);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: '请求体不是合法 JSON' }, 400, origin); }

  const model = String(body.model || 'qwen-plus');
  if (!MODELS.includes(model)) return json({ error: '不允许的模型：' + model }, 400, origin);
  const messages = body.messages;
  if (!Array.isArray(messages) || !messages.length) return json({ error: 'messages 不能为空' }, 400, origin);
  if (JSON.stringify(messages).length > 9_000_000) return json({ error: '内容过大（图片请先压缩）' }, 413, origin);

  const payload = {
    model,
    messages,
    temperature: typeof body.temperature === 'number' ? Math.min(1.5, Math.max(0, body.temperature)) : 0.2,
    max_tokens: Math.min(4096, Number(body.max_tokens) || 1500),
    stream: false,
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 55_000);
  try {
    const res = await fetch(BASE + '/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      // 不把上游原始报错整段透给前端，避免泄露账号信息
      let msg = 'HTTP ' + res.status;
      try { const j = JSON.parse(text); msg = j.error?.message || j.message || msg; } catch { /* ignore */ }
      return json({ error: '千问返回错误：' + msg }, res.status === 401 ? 500 : res.status, origin);
    }
    const data = JSON.parse(text);
    return json({
      content: data.choices?.[0]?.message?.content ?? '',
      usage: data.usage ?? null,
      model: data.model || model,
    }, 200, origin);
  } catch (e) {
    return json({ error: '调用超时或网络失败：' + (e as Error).message }, 504, origin);
  } finally {
    clearTimeout(timer);
  }
});
