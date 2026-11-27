// mcp.js — a small, dependency-free MCP server (Streamable HTTP, stateless, JSON responses).
// It only exposes actions on the database. It never calls any AI model.
import * as db from "./db.js";

const SERVER_INFO = { name: "sift", version: "1.0.0" };
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS =
  "Sift hosts candidate screening tests. You (the assistant) write the questions; Sift stores them, " +
  "serves the test at a public link, scores candidates and ranks them. New tests are created as drafts: " +
  "always give the user the edit_url so they can review and edit before publishing. " +
  "Never invent a candidate link; only share candidate_link values returned by these tools.";

const questionSchema = {
  type: "object",
  properties: {
    type: {
      type: "string",
      enum: ["mcq", "text"],
      description: "mcq = multiple choice, scored automatically. text = free-text answer, read by a human, not scored.",
    },
    prompt: { type: "string", description: "The question shown to the candidate." },
    options: {
      type: "array",
      items: { type: "string" },
      description: "mcq only: 2 to 6 answer options.",
    },
    correctIndex: {
      type: "integer",
      description: "mcq only: 0-based position of the correct option in `options`.",
    },
    points: { type: "integer", description: "mcq only: points for a correct answer. Default 1." },
  },
  required: ["type", "prompt"],
};

const idProp = {
  assessment_id: { type: "string", description: "The assessment_id returned by create_assessment or list_assessments." },
};

const TOOLS = [
  {
    name: "create_assessment",
    description:
      "Create a new candidate screening test as a DRAFT in the user's Sift workspace. Write the questions yourself " +
      "from the job description or brief the user gave you. Returns an edit_url where the user reviews and edits it.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Test title, e.g. 'Customer Support Associate screening test'." },
        role: { type: "string", description: "The job role being hired for." },
        intro: { type: "string", description: "Short welcome and instructions shown to candidates before they start." },
        time_limit_minutes: { type: "integer", description: "Time limit in minutes (1-180). Default 15." },
        pass_percent: { type: "integer", description: "Pass mark as a percentage (0-100). Default 60." },
        questions: { type: "array", items: questionSchema, description: "1 to 50 questions." },
      },
      required: ["title", "questions"],
    },
  },
  {
    name: "list_assessments",
    description: "List every screening test in the user's Sift workspace with its status and number of submissions.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_assessment",
    description: "Get one screening test in full, including every question and the correct answers.",
    inputSchema: { type: "object", properties: { ...idProp }, required: ["assessment_id"] },
  },
  {
    name: "update_assessment",
    description:
      "Change an existing screening test. Only the fields you send are changed. If you send `questions`, " +
      "it REPLACES the whole question list, so call get_assessment first and send the full edited list.",
    inputSchema: {
      type: "object",
      properties: {
        ...idProp,
        title: { type: "string" },
        role: { type: "string" },
        intro: { type: "string" },
        time_limit_minutes: { type: "integer" },
        pass_percent: { type: "integer" },
        questions: { type: "array", items: questionSchema },
      },
      required: ["assessment_id"],
    },
  },
  {
    name: "publish_assessment",
    description:
      "Publish a test so candidates can take it at its public link, or unpublish it. " +
      "Only do this when the user asks you to; otherwise let them publish from the app.",
    inputSchema: {
      type: "object",
      properties: {
        ...idProp,
        published: { type: "boolean", description: "true = live for candidates, false = back to draft. Default true." },
      },
      required: ["assessment_id"],
    },
  },
  {
    name: "get_results",
    description:
      "Get the ranked list of candidates who took a test: score, percent, pass/fail, time taken and their " +
      "free-text answers. Use it to summarise results or help the user shortlist.",
    inputSchema: { type: "object", properties: { ...idProp }, required: ["assessment_id"] },
  },
];

const reply = (data) => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});

function summary(a, ws, base) {
  return {
    assessment_id: a.id,
    title: a.title,
    role: a.role,
    status: a.status,
    question_count: a.questions.length,
    submission_count: a.submission_count ?? 0,
    time_limit_minutes: a.time_limit_minutes,
    pass_percent: a.pass_percent,
    edit_url: `${base}/w/${ws.token}/a/${a.id}`,
    candidate_link: a.status === "published" ? `${base}/t/${a.slug}` : null,
  };
}

async function mustGet(ws, id) {
  if (!id) throw new Error("assessment_id is required");
  const a = await db.getAssessment(ws.token, id);
  if (!a) throw new Error(`No assessment with id '${id}' in this workspace. Call list_assessments to see valid ids.`);
  return a;
}

async function callTool(name, args, ws, base) {
  switch (name) {
    case "create_assessment": {
      const a = await db.createAssessment(ws.token, args);
      return reply({
        message: "Draft created. Ask the user to review and edit it at edit_url, then publish it to get the candidate link.",
        ...summary(a, ws, base),
      });
    }
    case "list_assessments": {
      const list = await db.listAssessments(ws.token);
      return reply({
        workspace: ws.name,
        dashboard_url: `${base}/w/${ws.token}`,
        assessments: list.map((a) => summary(a, ws, base)),
      });
    }
    case "get_assessment": {
      const a = await mustGet(ws, args.assessment_id);
      return reply({ ...summary(a, ws, base), intro: a.intro, questions: a.questions });
    }
    case "update_assessment": {
      await mustGet(ws, args.assessment_id);
      const { assessment_id, status, ...fields } = args; // status is changed only via publish_assessment
      const a = await db.updateAssessment(ws.token, assessment_id, fields);
      return reply({ message: "Updated.", ...summary(a, ws, base) });
    }
    case "publish_assessment": {
      await mustGet(ws, args.assessment_id);
      const status = args.published === false ? "draft" : "published";
      const a = await db.updateAssessment(ws.token, args.assessment_id, { status });
      return reply({
        message: status === "published" ? "Published. Share candidate_link with candidates." : "Unpublished. The candidate link is now closed.",
        ...summary(a, ws, base),
      });
    }
    case "get_results": {
      const a = await mustGet(ws, args.assessment_id);
      const subs = await db.listSubmissions(a.id);
      const textQuestions = a.questions.filter((q) => q.type === "text");
      return reply({
        ...summary(a, ws, base),
        candidates: subs.map((s, i) => ({
          rank: i + 1,
          name: s.candidate_name,
          email: s.candidate_email,
          score: `${s.score}/${s.max_score}`,
          percent: s.percent,
          passed: s.passed,
          duration_seconds: s.duration_seconds,
          submitted_at: s.submitted_at,
          text_answers: textQuestions.map((q) => ({ question: q.prompt, answer: s.answers?.[q.id] ?? "" })),
        })),
      });
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// Handles one JSON-RPC message. Returns a response object, or null for notifications.
async function handle(msg, ws, base) {
  const { id, method, params } = msg || {};
  if (typeof method !== "string") return null; // not a request (e.g. a client response): ignore
  if (id === undefined || id === null) return null; // notification: no response
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
      try {
        return ok(await callTool(name, params.arguments || {}, ws, base));
      } catch (e) {
        // Tool-level errors go back as a normal result so the assistant can read them and retry.
        return ok({ content: [{ type: "text", text: `Error: ${e.message}` }], isError: true });
      }
    }
    case "resources/list":
      return ok({ resources: [] });
    case "prompts/list":
      return ok({ prompts: [] });
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

const escapeHtml = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Mounts POST /mcp/:token. `app` must already use express.json().
export function mountMcp(app, baseUrl) {
  app.post("/mcp/:token", async (req, res) => {
    try {
      const ws = await db.getWorkspace(req.params.token);
      if (!ws) {
        return res.status(404).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unknown workspace token in MCP URL" } });
      }
      const base = baseUrl(req);
      const body = req.body;
      if (Array.isArray(body)) {
        const out = (await Promise.all(body.map((m) => handle(m, ws, base)))).filter(Boolean);
        return out.length ? res.json(out) : res.status(202).end();
      }
      const out = await handle(body, ws, base);
      return out ? res.json(out) : res.status(202).end();
    } catch (e) {
      console.error("MCP error:", e);
      return res.status(500).json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
    }
  });

  // Friendly HTML info page when a human opens the MCP link in a web browser.
  // Non-browser MCP clients (e.g. Accept: text/event-stream) still get standard 405 JSON-RPC.
  app.get("/mcp/:token", async (req, res, next) => {
    if (!String(req.headers.accept || "").includes("text/html")) return next();
    try {
      const ws = await db.getWorkspace(req.params.token);
      if (!ws) {
        return res.status(404).type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP Endpoint · Sift</title><link rel="stylesheet" href="/style.css"></head><body><div class="container"><div class="topbar"><a class="brand" href="/">Sift</a></div><div class="card"><h1>Workspace not found</h1><p class="muted">Check your MCP link or create a new workspace on the home page.</p><a class="button primary" href="/">Go to Sift</a></div></div></body></html>`);
      }
      const base = baseUrl(req);
      const mcpUrl = `${base}/mcp/${ws.token}`;
      const dashUrl = `${base}/w/${ws.token}`;
      return res.status(200).type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sift MCP Endpoint</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <div class="container">
    <div class="topbar">
      <a class="brand" href="/">Sift</a>
      <a class="button" href="${escapeHtml(dashUrl)}">Open Dashboard</a>
    </div>
    <div class="card">
      <div class="row between" style="margin-bottom:8px">
        <h1 style="margin:0">Sift MCP Endpoint</h1>
        <span class="badge published">Ready for Claude</span>
      </div>
      <p class="muted">Workspace: <strong>${escapeHtml(ws.name)}</strong></p>
      <p class="small">This URL is a Streamable HTTP MCP endpoint (<code>POST</code> JSON-RPC). Paste it into Claude's Custom Connectors — it is not meant to be browsed directly.</p>
      <label for="mcp-url">Your MCP address</label>
      <div class="row">
        <input id="mcp-url" class="grow" type="text" readonly value="${escapeHtml(mcpUrl)}">
        <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('mcp-url').value);this.textContent='Copied'">Copy</button>
      </div>
      <ol class="plain small" style="margin-top:14px">
        <li>Open <strong>claude.ai</strong> → <strong>Settings</strong> → <strong>Connectors</strong> → <strong>Add custom connector</strong>.</li>
        <li>Name it <strong>Sift</strong>, paste the MCP address above, leave OAuth fields empty, and click <strong>Add</strong>.</li>
        <li>In a new chat, switch <strong>Sift</strong> on in the tools menu and ask Claude to create a screening test.</li>
      </ol>
      <div class="row" style="margin-top:14px">
        <a class="button primary" href="${escapeHtml(dashUrl)}">Open Workspace Dashboard</a>
      </div>
    </div>
    <div class="footer">Powered by Sift · No AI runs inside this app</div>
  </div>
</body>
</html>`);
    } catch (e) {
      return next(e);
    }
  });

  // This server has no server-to-client stream and no sessions, so non-HTML GET and DELETE are not offered.
  app.all("/mcp/:token", (req, res) => {
    res.set("Allow", "POST").status(405).json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed. Use POST." } });
  });
}
