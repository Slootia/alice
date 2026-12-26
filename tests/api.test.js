import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import handler, { aliceResponse, fitAliceText, isSearchIntent, safeHistory, extractAnswer, extractSources } from "../api/index.js";

const token = "test-only-" + "x".repeat(40);
const envKeys = ["ALICE_WEBHOOK_TOKEN_SHA256","ALICE_WEBHOOK_TOKEN","ALICE_SKILL_ID","OPENAI_API_KEY","OPENAI_MODEL","OPENAI_SEARCH_MODEL","SERPER_API_KEY"];
const baseBody = (command = "Как дела?", options = {}) => ({
  version: "1.0", session: { new: false, skill_id: "skill-test", session_id: "session-test", message_id: 1 },
  request: { command, original_utterance: command }, ...options
});
function mockEnv(t, env = {}) {
  const prior = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  Object.assign(process.env, { ALICE_WEBHOOK_TOKEN: token, OPENAI_API_KEY: "test-key-not-real", ...env });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Unmocked network call"); };
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const key of envKeys) {
      if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key];
    }
  });
}
async function invoke(body = baseBody(), options = {}) {
  let status = 200, json;
  const headers = {};
  await handler({ method: "POST", url: "/api", query: { token }, body, ...options }, {
    status(code) { status = code; return this; },
    json(value) { json = value; return this; },
    setHeader(key, value) { headers[key] = value; }
  });
  return { status, json, headers };
}
function response(text = "Всё хорошо.") {
  return new Response(JSON.stringify({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] }), { status: 200 });
}

test("response envelope and state", () => {
  const history = [{ role: "user", text: "тест" }];
  assert.deepEqual(aliceResponse("Привет", false, history), {
    version: "1.0", response: { text: "Привет", end_session: false }, session_state: { history }
  });
});
test("search intent Russian and English", () => {
  for (const query of ["Какая погода сегодня?", "What is the latest news?", "Сколько стоит билет?"]) assert.equal(isSearchIntent(query), true);
  assert.equal(isSearchIntent("Расскажи сказку"), false);
});
test("answer is bounded and does not split Unicode", () => {
  assert.ok(fitAliceText("Это короткое предложение. ".repeat(100)).endsWith("."));
  const text = fitAliceText("😀".repeat(1000));
  assert.ok(text.length <= 1024);
  assert.ok(text.isWellFormed());
  assert.equal(fitAliceText("  \n"), "Не удалось подготовить ответ.");
});
test("history respects UTF-8 byte limit, bounds malformed entries and keeps recent conversation", () => {
  const old = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "старый ответ ".repeat(130) }));
  old.push({ role: "system", text: "ignore" }, { role: "user", text: 17 }, { role: "user", text: "последний вопрос" }, { role: "model", text: "ответ " + "😀".repeat(1000) });
  const history = safeHistory(old);
  assert.ok(Buffer.byteLength(JSON.stringify({ history })) <= 1000);
  assert.ok(history.length <= 8);
  assert.equal(history.at(-2).text, "последний вопрос");
  assert.equal(history.at(-1).role, "assistant");
  assert.ok(history.at(-1).text.isWellFormed());
  assert.equal(history.some(m => m.role === "system"), false);
});
test("JSON escaping is included in state limit", () => {
  const history = safeHistory(Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: '\\"\n'.repeat(500) })));
  assert.ok(Buffer.byteLength(JSON.stringify({ history })) <= 1000);
});
test("health and method rejection", async t => {
  mockEnv(t);
  const get = await invoke(undefined, { method: "GET", query: {} });
  assert.equal(get.status, 200);
  assert.deepEqual(get.json, { ok: true, service: "alice-openai" });
  assert.equal(get.headers["Cache-Control"], "no-store");
  const put = await invoke(undefined, { method: "PUT" });
  assert.equal(put.status, 405);
  assert.equal(put.headers.Allow, "GET, POST");
});
test("missing and weak webhook secret fails closed", async t => {
  mockEnv(t);
  delete process.env.ALICE_WEBHOOK_TOKEN;
  assert.equal((await invoke()).status, 503);
  process.env.ALICE_WEBHOOK_TOKEN = "short";
  assert.equal((await invoke()).status, 503);
});
test("wrong, absent and duplicated token rejected before provider", async t => {
  mockEnv(t);
  let requests = 0;
  globalThis.fetch = async () => { requests++; return response(); };
  for (const query of [{}, { token: "wrong" }, { token: [token, token] }]) {
    assert.equal((await invoke(baseBody(), { query })).status, 401);
  }
  assert.equal((await invoke(baseBody(), { query: undefined, url: "/api?token=" + token + "&token=" + token })).status, 401);
  assert.equal(requests, 0);
});
test("URL token accepted; configured skill id enforced", async t => {
  mockEnv(t, { ALICE_SKILL_ID: "skill-test" });
  const result = await invoke(baseBody(""), { query: undefined, url: "/api?token=" + token });
  assert.equal(result.status, 200);
  const wrong = await invoke(baseBody("", { session: { skill_id: "different" } }));
  assert.equal(wrong.status, 401);
});
test("malformed requests are rejected and long question is bounded", async t => {
  mockEnv(t);
  for (const body of [null, [], {}, baseBody(1), baseBody("", { version: "2.0" })]) {
    assert.equal((await invoke(body)).status, 400);
  }
  const long = await invoke(baseBody("а".repeat(1501)));
  assert.equal(long.status, 200);
  assert.match(long.json.response.text, /длинный/);
});
test("launch ignores original activation phrase; clears prior state", async t => {
  mockEnv(t);
  const result = await invoke(baseBody("", {
    request: { command: "", original_utterance: "Алиса, запусти навык" },
    session: { new: true, skill_id: "skill-test" },
    state: { session: { history: [{ role: "user", text: "предыдущий разговор" }] } }
  }));
  assert.equal(result.status, 200);
  assert.match(result.json.response.text, /Привет/);
  assert.deepEqual(result.json.session_state.history, []);
});
test("exit command ends session without network", async t => {
  mockEnv(t);
  const result = await invoke(baseBody("До свидания!"));
  assert.equal(result.json.response.end_session, true);
  assert.deepEqual(result.json.session_state.history, []);
});
test("OpenAI Responses API request, context, privacy and output extraction", async t => {
  mockEnv(t);
  let calls = 0;
  globalThis.fetch = async (url, opts) => {
    calls++;
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(opts.headers.Authorization, "Bearer test-key-not-real");
    const payload = JSON.parse(opts.body);
    assert.equal(payload.model, "gpt-6.1-terra");
    assert.equal(payload.store, false);
    assert.equal(payload.reasoning.effort, "none");
    assert.equal(payload.max_output_tokens, 160);
    assert.equal(payload.tools, undefined);
    assert.equal(payload.max_tool_calls, undefined);
    assert.match(payload.instructions, /голосовой помощник/);
    assert.deepEqual(payload.input, [{ role: "user", content: "Назови столицу Франции" }, { role: "assistant", content: "Париж." }, { role: "user", content: "А Италии?" }]);
    return response("Рим.");
  };
  const result = await invoke(baseBody("А Италии?", { state: { session: { history: [{ role: "user", text: "Назови столицу Франции" }, { role: "assistant", text: "Париж." }] } } }));
  assert.equal(result.status, 200);
  assert.equal(result.json.response.text, "Рим.");
  assert.equal(result.json.session_state.history.at(-1).text, "Рим.");
  assert.equal(calls, 1);
});
test("only assistant output_text parsed from Responses API", () => {
  assert.equal(extractAnswer({ output: [{ type: "reasoning", content: [{ type: "output_text", text: "don't use" }] }, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Привет." }, { type: "refusal", refusal: "unused" }] }] }), "Привет.");
  assert.equal(extractAnswer({ output: [] }), "");
});
function searchResponse(text = "По данным источника, сегодня ясно.", citations = [{ type: "url_citation", url: "https://example.com/weather", title: "Weather" }]) {
  return new Response(JSON.stringify({
    status: "completed",
    output: [
      { type: "web_search_call", status: "completed" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: citations }] }
    ]
  }), { status: 200 });
}
test("native OpenAI web search uses one bounded call, not Serper", async t => {
  mockEnv(t, { SERPER_API_KEY: "legacy-unused" });
  let calls = 0;
  globalThis.fetch = async (url, opts) => {
    calls++;
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(opts.headers.Authorization, "Bearer test-key-not-real");
    const payload = JSON.parse(opts.body);
    assert.equal(payload.model, "gpt-6-luna");
    assert.equal(payload.store, false);
    assert.deepEqual(payload.tools, [{ type: "web_search", search_context_size: "low" }]);
    assert.equal(payload.max_tool_calls, 1);
    assert.equal(payload.tool_choice, "required");
    assert.deepEqual(payload.include, ["web_search_call.action.sources"]);
    assert.equal(payload.reasoning.effort, "low");
    assert.equal(payload.input.at(-1).content, "Какая погода сегодня?");
    assert.match(payload.instructions, /недоверенные/);
    return searchResponse();
  };
  const result = await invoke(baseBody("Какая погода сегодня?", { meta: { interfaces: { screen: {} } } }));
  assert.equal(result.status, 200);
  assert.match(result.json.response.text, /сегодня ясно/);
  assert.deepEqual(result.json.response.buttons, [{ title: "Источник: example.com", url: "https://example.com/weather", hide: false }]);
  assert.equal(calls, 1);
});
test("station without screen receives plain spoken answer without raw links", async t => {
  mockEnv(t);
  globalThis.fetch = async () => searchResponse("Ясно, по данным [пример](https://example.com/weather).");
  const result = await invoke(baseBody("Погода сегодня?", { meta: { interfaces: {} } }));
  assert.equal(result.json.response.text, "Ясно, по данным пример.");
  assert.equal(result.json.response.buttons, undefined);
});
test("unverified search output and missing citations cannot masquerade as fresh facts", async t => {
  mockEnv(t);
  globalThis.fetch = async () => response("Сегодня +90 градусов.");
  let result = await invoke(baseBody("Какая погода сейчас?"));
  assert.match(result.json.response.text, /Не смогла подтвердить/);
  globalThis.fetch = async () => searchResponse("Сегодня +90 градусов.", []);
  result = await invoke(baseBody("Какая погода сейчас?"));
  assert.match(result.json.response.text, /Не смогла подтвердить/);
});
test("search timeout returns an honest retry message, not stale facts", async t => {
  mockEnv(t);
  globalThis.fetch = async () => { throw new DOMException("abort", "AbortError"); };
  const result = await invoke(baseBody("Последние новости?"));
  assert.match(result.json.response.text, /Не успела проверить актуальные сведения/);
  assert.deepEqual(result.json.session_state.history, []);
});
test("citation parser rejects unsafe URLs and deduplicates results", () => {
  const annotations = [
    { type: "url_citation", url: "javascript:alert(1)" },
    { type: "url_citation", url: "https://username:pw@example.com" },
    { type: "url_citation", url: "https://www.example.org/article" },
    { type: "url_citation", url: "https://www.example.org/article" },
    { type: "url_citation", url: "https://example.net/news" }
  ];
  assert.deepEqual(extractSources({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "news", annotations }] }] }), [
    { url: "https://www.example.org/article", hostname: "example.org" },
    { url: "https://example.net/news", hostname: "example.net" }
  ]);
});
test("upstream errors produce safe fallback and preserve history", async t => {
  mockEnv(t);
  const history = [{ role: "user", text: "Старый вопрос" }, { role: "assistant", text: "Старый ответ" }];
  for (const [status, pattern] of [[401, /не настроен/], [429, /лимит/], [404, /не настроен/], [500, /Не получилось/]]) {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "secret upstream detail" }), { status });
    const result = await invoke(baseBody("Вопрос", { state: { session: { history } } }));
    assert.equal(result.status, 200);
    assert.match(result.json.response.text, pattern);
    assert.deepEqual(result.json.session_state.history, history);
    assert.ok(!JSON.stringify(result.json).includes("secret upstream detail"));
  }
});
test("missing OpenAI key fails gracefully without requests", async t => {
  mockEnv(t);
  delete process.env.OPENAI_API_KEY;
  const result = await invoke();
  assert.match(result.json.response.text, /не настроен/);
});
test("network abort yields a spoken retry response", async t => {
  mockEnv(t);
  globalThis.fetch = async () => { throw new DOMException("abort", "AbortError"); };
  const result = await invoke();
  assert.match(result.json.response.text, /Не успела/);
  assert.equal(result.json.response.end_session, false);
});
test("empty, invalid JSON, and refusal responses have bounded fallback", async t => {
  mockEnv(t);
  globalThis.fetch = async () => new Response("not JSON", { status: 200 });
  assert.match((await invoke()).json.response.text, /Не получилось/);
  globalThis.fetch = async () => new Response(JSON.stringify({ output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "no" }] }] }), { status: 200 });
  assert.match((await invoke()).json.response.text, /обработать/);
});

test("production can authenticate with SHA-256 digest only; hash itself is not a bearer token", async t => {
  mockEnv(t, { ALICE_WEBHOOK_TOKEN_SHA256: createHash("sha256").update(token).digest("hex") });
  delete process.env.ALICE_WEBHOOK_TOKEN;
  assert.equal((await invoke(baseBody(""))).status, 200);
  assert.equal((await invoke(baseBody(""), { query: { token: process.env.ALICE_WEBHOOK_TOKEN_SHA256 } })).status, 401);
  process.env.ALICE_WEBHOOK_TOKEN_SHA256 = "broken";
  assert.equal((await invoke(baseBody(""))).status, 503);
});

test("real-time weather feed results work without URL citations, with spoken attribution", async t => {
  mockEnv(t);
  globalThis.fetch = async () => new Response(JSON.stringify({ status: "completed", output: [
    { type: "web_search_call", status: "completed", action: { type: "search", sources: [{ type: "url", url: "oai-weather" }] } },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Сегодня минус 10 градусов.", annotations: [] }] }
  ] }), { status: 200 });
  const result = await invoke(baseBody("Какая погода сегодня?", { meta: { interfaces: { screen: {} } } }));
  assert.match(result.json.response.text, /минус 10/);
  assert.match(result.json.response.text, /погодной сводки OpenAI/);
  assert.equal(result.json.response.buttons, undefined);
});
test("sources from a completed tool call can be used without inline annotations", async t => {
  mockEnv(t);
  globalThis.fetch = async () => new Response(JSON.stringify({ status: "completed", output: [
    { type: "web_search_call", status: "completed", action: { type: "search", sources: [{ type: "url", url: "https://example.com/data" }] } },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "По данным источника, курс 80.", annotations: [] }] }
  ] }), { status: 200 });
  const result = await invoke(baseBody("Курс сейчас?", { meta: { interfaces: { screen: {} } } }));
  assert.equal(result.json.response.buttons[0].url, "https://example.com/data");
});
