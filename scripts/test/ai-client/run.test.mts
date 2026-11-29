/*
 * Plain-Node test (no network) — AI client retry and log privacy
 * (lib/ai/client.ts).
 *
 * Gemini is never called: the SDK's requests to
 * generativelanguage.googleapis.com are intercepted and answered with canned
 * responses; console output is captured.
 *
 * Proves: a transient 503 UNAVAILABLE is retried by the SDK's bounded
 * backoff and the request then succeeds; at most 3 attempts in total, with a
 * bounded extra wait; 429 / 400 / 401 / 404 / 500 are NOT retried; a retried
 * chat round never re-runs a tool; tool arguments and results (a seller's
 * earnings) and tool error messages are never logged — only the tool name,
 * round, outcome and duration; and the shared error logger keeps Google's
 * own error message but never an app error's message.
 *
 * Run: npx tsx scripts/test/ai-client/run.test.mts
 */
process.env.GEMINI_API_KEY = "test-gemini-key-NEVER-REAL";

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.info(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}

// ---- fake Gemini: a queue of responses, one per HTTP request ----
let queue: { status: number; json: unknown }[] = [];
let calls = 0;
const text = (t: string) => ({ status: 200, json: { candidates: [{ content: { role: "model", parts: [{ text: t }] }, finishReason: "STOP" }] } });
const toolCall = (name: string) => ({ status: 200, json: { candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args: {} } }] }, finishReason: "STOP" }] } });
const err = (status: number, statusText: string, message: string) => ({ status, json: { error: { code: status, message, status: statusText } } });
const HIGH_DEMAND = err(503, "UNAVAILABLE", "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.");

globalThis.fetch = (async (input: any) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  if (!url.includes("generativelanguage.googleapis.com")) throw new Error(`Unexpected request: ${url}`);
  calls++;
  const next = queue.shift() ?? err(500, "INTERNAL", "queue empty");
  return new Response(JSON.stringify(next.json), { status: next.status, headers: { "content-type": "application/json" } });
}) as typeof fetch;

// ---- capture log / error output ----
const logged: string[] = [];
const realLog = console.log, realError = console.error;
console.log = (...a: unknown[]) => { logged.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); };
console.error = (...a: unknown[]) => { logged.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); };

const { generateText, chatWithTools, logAIError, safeErrorInfo, GEMINI_RETRY_OPTIONS } = await import("../../../lib/ai/client.ts");
const run = async (fn: () => Promise<unknown>) => {
  const t0 = Date.now();
  try { return { ok: true as const, value: await fn(), ms: Date.now() - t0 }; }
  catch (e) { return { ok: false as const, error: e as any, ms: Date.now() - t0 }; }
};
const ask = () => generateText({ systemPrompt: "s", userPrompt: "u" });

try {
  // ---- retry ----
  check("C1 retry is configured narrowly: 3 attempts in total, 503 only, delays 0.5 s -> capped at 2 s",
    GEMINI_RETRY_OPTIONS.attempts === 3 && JSON.stringify(GEMINI_RETRY_OPTIONS.httpStatusCodes) === "[503]" &&
    GEMINI_RETRY_OPTIONS.initialDelay === 0.5 && GEMINI_RETRY_OPTIONS.maxDelay === 2);

  calls = 0; queue = [HIGH_DEMAND, text("hello")];
  const r1 = await run(ask);
  check("R1 a 503 'high demand' is retried and the request then succeeds (2 requests)", r1.ok && r1.value === "hello" && calls === 2, `calls=${calls} ${r1.ms}ms`);

  calls = 0; queue = [HIGH_DEMAND, HIGH_DEMAND, text("third time")];
  const r2 = await run(ask);
  check("R2 two 503s then success -> succeeds on the 3rd and last attempt", r2.ok && r2.value === "third time" && calls === 3, `calls=${calls} ${r2.ms}ms`);

  calls = 0; queue = [HIGH_DEMAND, HIGH_DEMAND, HIGH_DEMAND, HIGH_DEMAND, text("never")];
  const r3 = await run(ask);
  check("R3 a persistent 503 stops after exactly 3 attempts (no retry storm) and surfaces the 503",
    !r3.ok && calls === 3 && r3.error?.status === 503, `calls=${calls} status=${r3.ok ? "-" : r3.error?.status} ${r3.ms}ms`);
  check("R4 the extra wait is bounded (2 retries, each capped at 2 s: well under 5 s)", !r3.ok && r3.ms < 5000, `${r3.ms}ms`);

  for (const [status, statusText] of [[429, "RESOURCE_EXHAUSTED"], [400, "INVALID_ARGUMENT"], [401, "UNAUTHENTICATED"], [404, "NOT_FOUND"], [500, "INTERNAL"]] as const) {
    calls = 0; queue = [err(status, statusText, "permanent"), text("should not be reached")];
    const r = await run(ask);
    check(`R5 ${status} ${statusText} is NOT retried (1 request, error surfaced)`, !r.ok && calls === 1 && r.error?.status === status, `calls=${calls}`);
  }

  // ---- tool rounds ----
  let toolRuns = 0;
  calls = 0; logged.length = 0;
  queue = [toolCall("getSellerSales"), HIGH_DEMAND, text("Your total earnings are shown in Wallet.")];
  const chat = await run(() => chatWithTools({
    systemPrompt: "s", history: [], message: "What are my total earnings so far?",
    tools: [{ name: "getSellerSales", description: "d", parameters: { type: "object", properties: {} } }],
    executeTool: async () => { toolRuns++; return { totalOrders: 40, grossSales: 9937, netEarnings: 9937, withdrawableNow: 9937 }; },
  }));
  check("T1 a 503 on the round after a tool call is retried at the HTTP level — the tool runs ONCE, the chat succeeds",
    chat.ok && toolRuns === 1 && calls === 3, `toolRuns=${toolRuns} calls=${calls}`);

  // ---- log privacy ----
  const toolLog = logged.join("\n");
  check("P1 the tool's result (sales, earnings) is NOT in the logs", !/9937|grossSales|netEarnings|withdrawableNow|totalOrders/.test(toolLog), toolLog);
  check("P2 only safe metadata is logged for the tool: its name, round, outcome and duration", /AI Engine: tool getSellerSales round 1 ok/.test(toolLog) && /"ms":\d+/.test(toolLog), toolLog);

  logged.length = 0; calls = 0;
  queue = [toolCall("getSellerSales"), text("done")];
  await run(() => chatWithTools({
    systemPrompt: "s", history: [], message: "q",
    tools: [{ name: "getSellerSales", description: "d", parameters: { type: "object", properties: {} } }],
    executeTool: async () => { throw new Error("seller seller_uid_123 earnings 9937 lookup failed"); },
  }));
  const failLog = logged.join("\n");
  check("P3 a failing tool logs its name and error type only — never the error message (it may carry data)",
    /tool getSellerSales round 1 failed/.test(failLog) && !/seller_uid_123|9937|lookup failed/.test(failLog), failLog);

  logged.length = 0;
  const apiError = Object.assign(new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'), { name: "ApiError", status: 503 });
  logAIError("Seller AI chat error:", apiError);
  logAIError("Seller AI chat error:", new Error("Firestore document sellers/uid_secret_42 earnings 9937 missing"));
  const routeLog = logged.join("\n");
  check("P4 route errors: Google's own error (status + message) is kept for diagnosis",
    /"status":503/.test(routeLog) && /high demand/.test(routeLog), routeLog);
  check("P5 route errors: an application error's message (ids, figures) is never logged — name only",
    !/uid_secret_42|9937|missing/.test(routeLog) && JSON.stringify(safeErrorInfo(new TypeError("secret 9937"))) === '{"name":"TypeError","status":null}', routeLog);
  check("P6 the Gemini key never appears in any log line", !logged.join("\n").includes("test-gemini-key-NEVER-REAL"));
} catch (e) {
  check("HARNESS ERROR", false, String((e as Error)?.stack || e));
} finally {
  console.log = realLog;
  console.error = realError;
}

console.info(`\n${pass}/${pass + fail} ai-client checks passed`);
process.exit(fail === 0 ? 0 : 1);
