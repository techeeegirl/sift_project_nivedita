// server.js — web server for Sift: pages, JSON API and the MCP endpoint. No AI code anywhere.
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as db from "./db.js";
import { mountMcp } from "./mcp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const PORT = process.env.PORT || 3000;

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "1mb" }));
app.use(express.static(PUBLIC));

// Public address of this app. On Render, RENDER_EXTERNAL_URL is set automatically.
const baseUrl = (req) =>
  (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");

const page = (file) => (req, res) => res.sendFile(path.join(PUBLIC, file));
const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => res.status(e.status || 400).json({ error: e.message }));
const notFound = (message) => Object.assign(new Error(message), { status: 404 });

app.get("/healthz", (req, res) => res.json({ ok: true }));

// ---------- pages (static HTML files that call the JSON API below) ----------
app.get("/w/:token", page("dashboard.html"));
app.get("/w/:token/a/:id", page("editor.html"));
app.get("/t/:slug", page("test.html"));

// ---------- MCP endpoint: POST /mcp/:token ----------
mountMcp(app, baseUrl);

// ---------- workspace API (the secret token in the URL is the login) ----------
app.post("/api/workspaces", wrap(async (req, res) => {
  const ws = await db.createWorkspace(req.body?.name);
  const base = baseUrl(req);
  res.json({ token: ws.token, name: ws.name, dashboard_url: `${base}/w/${ws.token}`, mcp_url: `${base}/mcp/${ws.token}` });
}));

const withWorkspace = (req, res, next) => {
  db.getWorkspace(req.params.token)
    .then((ws) => {
      if (!ws) return res.status(404).json({ error: "Workspace not found" });
      req.ws = ws;
      next();
    })
    .catch((e) => res.status(500).json({ error: e.message }));
};

app.get("/api/w/:token", withWorkspace, wrap(async (req, res) => {
  const base = baseUrl(req);
  const assessments = await db.listAssessments(req.ws.token);
  res.json({
    workspace: { name: req.ws.name },
    mcp_url: `${base}/mcp/${req.ws.token}`,
    assessments: assessments.map((a) => ({ ...a, public_url: `${base}/t/${a.slug}` })),
  });
}));

app.post("/api/w/:token/assessments", withWorkspace, wrap(async (req, res) => {
  const a = await db.createAssessment(req.ws.token, {
    title: req.body?.title || "Untitled test",
    questions: [{ type: "mcq", prompt: "Your first question", options: ["Option A", "Option B"], correctIndex: 0, points: 1 }],
  });
  res.json({ assessment: a });
}));

app.get("/api/w/:token/assessments/:id", withWorkspace, wrap(async (req, res) => {
  const a = await db.getAssessment(req.ws.token, req.params.id);
  if (!a) throw notFound("Test not found");
  const submissions = await db.listSubmissions(a.id);
  res.json({ assessment: a, public_url: `${baseUrl(req)}/t/${a.slug}`, submissions });
}));

app.put("/api/w/:token/assessments/:id", withWorkspace, wrap(async (req, res) => {
  const a = await db.updateAssessment(req.ws.token, req.params.id, req.body || {});
  if (!a) throw notFound("Test not found");
  res.json({ assessment: a, public_url: `${baseUrl(req)}/t/${a.slug}` });
}));

app.delete("/api/w/:token/assessments/:id", withWorkspace, wrap(async (req, res) => {
  const deleted = await db.deleteAssessment(req.ws.token, req.params.id);
  if (!deleted) throw notFound("Test not found");
  res.json({ ok: true });
}));

// ---------- public candidate API (never sends the correct answers) ----------
app.get("/api/t/:slug", wrap(async (req, res) => {
  const a = await db.getAssessmentBySlug(req.params.slug);
  if (!a || a.status !== "published") throw notFound("This test is not open.");
  res.json({
    title: a.title,
    role: a.role,
    intro: a.intro,
    time_limit_minutes: a.time_limit_minutes,
    questions: a.questions.map((q) => ({ id: q.id, type: q.type, prompt: q.prompt, options: q.options, points: q.points })),
  });
}));

app.post("/api/t/:slug/submit", wrap(async (req, res) => {
  const a = await db.getAssessmentBySlug(req.params.slug);
  if (!a || a.status !== "published") throw notFound("This test is not open.");
  await db.createSubmission(a, req.body || {});
  res.json({ ok: true, message: "Thanks! Your answers have been submitted." });
}));

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));

db.init()
  .then(() => app.listen(PORT, () => console.log(`Sift is running on port ${PORT}`)))
  .catch((e) => {
    console.error("Could not start: database setup failed.", e);
    process.exit(1);
  });
