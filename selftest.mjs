// selftest.mjs — checks the whole Sift flow against a running server. No AI code.
// Usage:  node selftest.mjs                      (tests http://localhost:3000)
//         node selftest.mjs https://your-app.onrender.com
const BASE = (process.argv[2] || "http://localhost:3000").replace(/\/+$/, "");
let failed = 0;
let rpcId = 0;

function check(name, ok, detail) {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (!ok && detail ? "  ->  " + detail : ""));
  if (!ok) failed++;
}

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (e) {
    data = null;
  }
  return { status: res.status, data, text, type: res.headers.get("content-type") || "" };
}

const rpc = (token, method, params) => call("POST", "/mcp/" + token, { jsonrpc: "2.0", id: ++rpcId, method, params });

async function tool(token, name, args) {
  const r = await rpc(token, "tools/call", { name, arguments: args });
  const result = r.data && r.data.result;
  const text = result && result.content && result.content[0] ? result.content[0].text : "";
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    parsed = null;
  }
  return { isError: !!(result && result.isError), text, parsed: parsed || {} };
}

const QUESTIONS = [
  { type: "mcq", prompt: "2 + 2 = ?", options: ["3", "4", "5"], correctIndex: 1, points: 2 },
  { type: "mcq", prompt: "Capital of France?", options: ["Paris", "Rome"], correctIndex: 0, points: 1 },
  { type: "text", prompt: "Why do you want this job?" },
];

async function main() {
  console.log("Testing " + BASE + "\n");

  let r = await call("GET", "/healthz");
  check("1  server is up", r.status === 200 && r.data && r.data.ok === true, "status " + r.status);

  r = await call("POST", "/api/workspaces", { name: "Self-test" });
  const token = r.data && r.data.token;
  check("2  create workspace", r.status === 200 && !!token && String(r.data.mcp_url).endsWith("/mcp/" + token), r.text);
  if (!token) throw new Error("Cannot continue without a workspace.");

  r = await rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "selftest", version: "1.0" } });
  const init = (r.data && r.data.result) || {};
  check("3  MCP initialize", r.status === 200 && init.serverInfo && init.serverInfo.name === "sift" && init.protocolVersion === "2025-06-18" && !!init.capabilities.tools, r.text);

  r = await call("POST", "/mcp/" + token, { jsonrpc: "2.0", method: "notifications/initialized" });
  check("4  MCP notification returns 202", r.status === 202, "status " + r.status);

  r = await rpc(token, "tools/list");
  const names = ((r.data && r.data.result && r.data.result.tools) || []).map((t) => t.name).sort().join(",");
  check("5  MCP lists 6 tools", names === "create_assessment,get_assessment,get_results,list_assessments,publish_assessment,update_assessment", names);

  r = await rpc("not-a-real-token", "tools/list");
  check("6  wrong token is refused", r.status === 404, "status " + r.status);

  let t = await tool(token, "create_assessment", {
    title: "Self-test screening",
    role: "Tester",
    intro: "Hello",
    time_limit_minutes: 5,
    pass_percent: 60,
    questions: QUESTIONS,
  });
  const id = t.parsed.assessment_id;
  check("7  Claude-style create makes a draft", !t.isError && !!id && t.parsed.status === "draft" && t.parsed.candidate_link === null && t.parsed.question_count === 3, t.text);
  if (!id) throw new Error("Cannot continue without a test.");

  t = await tool(token, "create_assessment", { title: "Bad", questions: [{ type: "mcq", prompt: "x", options: ["a", "b"], correctIndex: 7 }] });
  check("8  invalid question gives a readable error", t.isError && t.text.includes("correctIndex"), t.text);

  r = await call("GET", "/api/w/" + token + "/assessments/" + id);
  const a = r.data && r.data.assessment;
  const slug = a && a.slug;
  check("9  app can load the test Claude created", r.status === 200 && !!slug && a.questions.length === 3, r.text);

  r = await call("GET", "/api/t/" + slug);
  check("10 draft is closed to candidates", r.status === 404, "status " + r.status);

  const edited = a.questions.map((q) => ({ ...q }));
  edited[0].prompt = "What is 2 + 2?";
  r = await call("PUT", "/api/w/" + token + "/assessments/" + id, { title: "Self-test screening (edited)", pass_percent: 70, questions: edited });
  const b = r.data && r.data.assessment;
  check("11 a person can edit it", r.status === 200 && b.title.endsWith("(edited)") && b.pass_percent === 70 && b.questions[0].prompt === "What is 2 + 2?" && b.questions[0].id === a.questions[0].id, r.text);

  t = await tool(token, "get_assessment", { assessment_id: id });
  check("12 Claude sees the human edit", !t.isError && t.parsed.title === "Self-test screening (edited)" && t.parsed.questions.length === 3, t.text);

  t = await tool(token, "update_assessment", { assessment_id: id, time_limit_minutes: 7 });
  check("13 Claude can update one field", !t.isError && t.parsed.time_limit_minutes === 7 && t.parsed.question_count === 3, t.text);

  t = await tool(token, "publish_assessment", { assessment_id: id });
  check("14 publish gives a candidate link", !t.isError && t.parsed.status === "published" && String(t.parsed.candidate_link).endsWith("/t/" + slug), t.text);

  r = await call("GET", "/api/t/" + slug);
  const pub = r.data || {};
  const leaked = JSON.stringify(pub).includes("correctIndex");
  check("15 candidates get the test without the answers", r.status === 200 && pub.questions && pub.questions.length === 3 && !leaked, leaked ? "correct answers are visible to candidates" : r.text);

  const q = b.questions;
  r = await call("POST", "/api/t/" + slug + "/submit", { name: "Asha Rao", email: "asha@example.com", answers: { [q[0].id]: 1, [q[1].id]: 0, [q[2].id]: "I like testing." }, duration_seconds: 120 });
  check("16 candidate 1 submits", r.status === 200 && r.data.ok === true, r.text);

  r = await call("POST", "/api/t/" + slug + "/submit", { name: "Asha Rao", email: "ASHA@example.com", answers: {}, duration_seconds: 5 });
  check("17 second attempt with same email is refused", r.status === 400 && /already submitted/.test(r.text), "status " + r.status + " " + r.text);

  r = await call("POST", "/api/t/" + slug + "/submit", { name: "Ben Roy", email: "ben@example.com", answers: { [q[0].id]: 0, [q[1].id]: 0 }, duration_seconds: 60 });
  check("18 candidate 2 submits", r.status === 200, r.text);

  r = await call("POST", "/api/t/" + slug + "/submit", { name: "", email: "nobody", answers: {} });
  check("19 missing name is refused", r.status === 400, "status " + r.status);

  t = await tool(token, "get_results", { assessment_id: id });
  const c = t.parsed.candidates || [];
  check(
    "20 results are scored and ranked",
    !t.isError && c.length === 2 && c[0].name === "Asha Rao" && c[0].score === "3/3" && c[0].percent === 100 && c[0].passed === true &&
      c[1].name === "Ben Roy" && c[1].percent === 33 && c[1].passed === false && c[0].text_answers[0].answer === "I like testing.",
    t.text
  );

  t = await tool(token, "list_assessments", {});
  const mine = (t.parsed.assessments || []).find((x) => x.assessment_id === id);
  check("21 list shows 2 submissions", !!mine && mine.submission_count === 2, t.text);

  r = await call("GET", "/api/w/" + token);
  check("22 dashboard data loads", r.status === 200 && r.data.assessments.length === 1 && r.data.assessments[0].submission_count === 2, r.text);

  const pages = ["/", "/w/" + token, "/w/" + token + "/a/" + id, "/t/" + slug, "/style.css", "/app.js"];
  let pagesOk = true;
  let pageDetail = "";
  for (const p of pages) {
    const pr = await call("GET", p);
    if (pr.status !== 200 || pr.text.length < 200) {
      pagesOk = false;
      pageDetail += p + " -> status " + pr.status + "; ";
    }
  }
  check("23 all pages and files are served", pagesOk, pageDetail);

  t = await tool(token, "publish_assessment", { assessment_id: id, published: false });
  r = await call("GET", "/api/t/" + slug);
  check("24 unpublish closes the link", !t.isError && r.status === 404, "status " + r.status);

  r = await call("DELETE", "/api/w/" + token + "/assessments/" + id);
  check("25 delete works (cleans up this self-test)", r.status === 200 && r.data.ok === true, r.text);

  console.log("\n" + (failed === 0 ? "ALL 25 CHECKS PASSED" : failed + " CHECK(S) FAILED"));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.log("\nFAIL  self-test stopped: " + e.message);
  console.log("Is the server running at " + BASE + " ?");
  process.exit(1);
});
