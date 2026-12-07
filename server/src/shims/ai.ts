// Replacements for the Space runtime's ctx.tool.web_search and
// ctx.inference.complete, used only by the refreshAnnouncements action.
//
// web_search: Brave Search API when BRAVE_API_KEY is set; otherwise a
// best-effort DuckDuckGo HTML search; otherwise an empty result set (the
// action then reports "无结果" instead of failing).
//
// inference.complete: when OPENAI_BASE_URL + OPENAI_API_KEY are set (any
// OpenAI-compatible endpoint, e.g. the user's own gateway), the prompt is
// sent to chat/completions and the JSON answer is validated against the
// caller's zod schema. Without an endpoint, a conservative rule-based
// fallback runs: it only marks something "published" when an official
// source in the results explicitly says so, and its details say plainly
// that the judgement is rule-based.

export interface SearchItem {
  title: string;
  url: string;
  snippet: string;
  source: string;
}

export interface AiEnv {
  BRAVE_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
}

async function braveSearch(query: string, key: string): Promise<SearchItem[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=8&search_lang=zh-hans`;
  const res = await fetch(url, {
    headers: { "X-Subscription-Token": key, Accept: "application/json" },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`brave search ${res.status}`);
  const data = (await res.json()) as {
    web?: {
      results?: Array<{
        title?: string;
        url?: string;
        description?: string;
      }>;
    };
  };
  return (data.web?.results ?? []).map((r) => ({
    title: r.title ?? "",
    url: r.url ?? "",
    snippet: r.description ?? "",
    source: r.url ? new URL(r.url).hostname : "",
  }));
}

function decodeHtml(s: string): string {
  return s
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

async function ddgSearch(query: string): Promise<SearchItem[]> {
  const res = await fetch("https://html.duckduckgo.com/html/", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `q=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`ddg search ${res.status}`);
  const html = await res.text();
  const items: SearchItem[] = [];
  const re =
    /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of html.matchAll(re)) {
    const rawHref = m[1] ?? "";
    let href = rawHref;
    try {
      const u = new URL(rawHref, "https://duckduckgo.com");
      href = u.searchParams.get("uddg") ?? rawHref;
    } catch {
      href = rawHref;
    }
    items.push({
      title: decodeHtml(m[2] ?? ""),
      url: href,
      snippet: decodeHtml(m[3] ?? ""),
      source: (() => {
        try {
          return new URL(href).hostname;
        } catch {
          return "";
        }
      })(),
    });
    if (items.length >= 8) break;
  }
  return items;
}

export function makeWebSearch(env: AiEnv) {
  return async (query: string): Promise<unknown> => {
    try {
      const results = env.BRAVE_API_KEY
        ? await braveSearch(query, env.BRAVE_API_KEY)
        : await ddgSearch(query);
      return { content: { results } };
    } catch {
      return { content: { results: [] } };
    }
  };
}

interface ZodLike {
  parse: (value: unknown) => Record<string, unknown>;
}

async function llmComplete(
  env: AiEnv,
  prompt: string,
  schema: ZodLike,
): Promise<Record<string, unknown>> {
  const base = (env.OPENAI_BASE_URL ?? "").replace(/\/$/, "");
  const res = await fetch(`${base}/chat/completions`, {
    signal: AbortSignal.timeout(30000),
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: env.OPENAI_MODEL ?? "gemini-3.1-flash-lite-preview",
      messages: [
        {
          role: "system",
          content:
            "你是一个信息核查助手。只依据用户给出的搜索结果作答，只输出一个 JSON 对象，不要输出任何其他文字。",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0,
    }),
  });
  if (!res.ok) throw new Error(`llm ${res.status}`);
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = data.choices?.[0]?.message?.content ?? "";
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("llm returned no JSON");
  return schema.parse(JSON.parse(text.slice(start, end + 1)));
}

// Conservative fallback: never claims "published" unless an official
// domain appears in the search RESULTS together with explicit 2027
// wording. Only the numbered result blocks are examined — the prompt's
// own instruction text mentions the same domains and phrases, and must
// not be allowed to match itself.
function resultBlocks(prompt: string): string {
  const lines = prompt.split("\n");
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\d+\.\s/.test(line)) {
      blocks.push(`${line}\n${lines[i + 1] ?? ""}`);
    }
  }
  return blocks.join("\n");
}

function ruleBasedComplete(prompt: string, schema: ZodLike) {
  const blocks = resultBlocks(prompt);
  const hasOfficial2027 =
    /ruankao\.org\.cn/.test(blocks) &&
    /2027\s*年?[^。\n]{0,40}(工作安排|考试计划|批次安排)/.test(blocks);
  const hasZj =
    /(zjks\.gov\.cn|zhejiang\.gov\.cn|zj\.gov\.cn)/.test(blocks) &&
    /2027[^。\n]{0,40}(报名|报考)/.test(blocks);
  return schema.parse({
    examPlanPublished: hasOfficial2027,
    examPlanDetail: hasOfficial2027
      ? "搜索结果中出现了中国计算机技术职业资格网的 2027 年安排相关页面（规则模式自动核查，请打开来源链接人工确认）。"
      : "未在搜索结果中发现中国计算机技术职业资格网发布 2027 年度考试工作安排（规则模式自动核查）；目前可查的最新仍为 2026 年度安排。",
    zhejiangPublished: hasZj,
    zhejiangDetail: hasZj
      ? "搜索结果中出现了浙江省 2027 年上半年软考报名相关官方页面（规则模式自动核查，请打开来源链接人工确认）。"
      : "未在搜索结果中发现浙江省发布 2027 年上半年软考报名通知（规则模式自动核查）。",
    summary: "继续按计划复习；本机未配置推理服务，公告状态为规则模式核查结果，重要节点请以官网为准。",
  });
}

export function makeInference(env: AiEnv) {
  return {
    complete: async (
      prompt: string,
      opts: { schema: ZodLike },
    ): Promise<Record<string, unknown>> => {
      if (env.OPENAI_BASE_URL && env.OPENAI_API_KEY) {
        try {
          return await llmComplete(env, prompt, opts.schema);
        } catch {
          return ruleBasedComplete(prompt, opts.schema);
        }
      }
      return ruleBasedComplete(prompt, opts.schema);
    },
  };
}
