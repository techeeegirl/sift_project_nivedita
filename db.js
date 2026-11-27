// db.js — all database access for Sift (PostgreSQL). No AI code anywhere.
import pg from "pg";
import crypto from "node:crypto";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Put it in .env (local) or in the host's environment variables.");
  process.exit(1);
}
const isLocal = /localhost|127\.0\.0\.1/.test(url);
const pool = new pg.Pool({
  connectionString: url,
  ssl: isLocal ? false : { rejectUnauthorized: false },
});

export const newId = (bytes = 8) => crypto.randomBytes(bytes).toString("hex");

const clamp = (value, min, max, fallback) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

const slugify = (s) =>
  String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "test";

export async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workspaces (
      token TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS assessments (
      id TEXT PRIMARY KEY,
      workspace_token TEXT NOT NULL REFERENCES workspaces(token) ON DELETE CASCADE,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT '',
      intro TEXT NOT NULL DEFAULT '',
      time_limit_minutes INT NOT NULL DEFAULT 15,
      pass_percent INT NOT NULL DEFAULT 60,
      status TEXT NOT NULL DEFAULT 'draft',
      questions JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY,
      assessment_id TEXT NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
      candidate_name TEXT NOT NULL,
      candidate_email TEXT NOT NULL,
      answers JSONB NOT NULL DEFAULT '{}'::jsonb,
      score INT NOT NULL DEFAULT 0,
      max_score INT NOT NULL DEFAULT 0,
      percent INT NOT NULL DEFAULT 0,
      passed BOOLEAN NOT NULL DEFAULT false,
      duration_seconds INT,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (assessment_id, candidate_email)
    );
  `);
}

// ---------- questions: validation + scoring ----------

// Question shape stored in assessments.questions:
//   { id, type: "mcq", prompt, options: [..2-6 strings], correctIndex, points }
//   { id, type: "text", prompt, points: 0 }   (free-text, reviewed by a human, not auto-scored)
export function normalizeQuestions(list) {
  if (!Array.isArray(list) || list.length === 0) throw new Error("questions must be a non-empty array");
  if (list.length > 50) throw new Error("A test can have at most 50 questions");
  return list.map((q, i) => {
    const n = i + 1;
    const type = q?.type === "text" ? "text" : "mcq";
    const prompt = String(q?.prompt ?? "").trim();
    if (!prompt) throw new Error(`Question ${n}: prompt is required`);
    const id = typeof q.id === "string" && q.id ? q.id : newId(4);
    if (type === "text") return { id, type, prompt, points: 0 };
    const options = Array.isArray(q.options) ? q.options.map((o) => String(o ?? "").trim()) : [];
    if (options.length < 2 || options.length > 6) throw new Error(`Question ${n}: needs 2 to 6 options`);
    if (options.some((o) => !o)) throw new Error(`Question ${n}: options cannot be empty`);
    const correctIndex = Number(q.correctIndex);
    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) {
      throw new Error(`Question ${n}: correctIndex must be the 0-based position of the right option`);
    }
    return { id, type, prompt, options, correctIndex, points: clamp(q.points, 1, 100, 1) };
  });
}

export function scoreAnswers(questions, answers) {
  let score = 0;
  let max = 0;
  for (const q of questions) {
    if (q.type !== "mcq") continue;
    max += q.points;
    const a = answers?.[q.id];
    if (a !== undefined && a !== null && a !== "" && Number(a) === q.correctIndex) score += q.points;
  }
  const percent = max === 0 ? 100 : Math.round((score / max) * 100);
  return { score, max, percent };
}

// ---------- workspaces ----------

export async function createWorkspace(name) {
  const clean = String(name ?? "").trim().slice(0, 80) || "My workspace";
  const token = newId(16);
  const { rows } = await pool.query(
    "INSERT INTO workspaces (token, name) VALUES ($1, $2) RETURNING *",
    [token, clean]
  );
  return rows[0];
}

export async function getWorkspace(token) {
  const { rows } = await pool.query("SELECT * FROM workspaces WHERE token = $1", [String(token)]);
  return rows[0] || null;
}

// ---------- assessments ----------

export async function listAssessments(token) {
  const { rows } = await pool.query(
    `SELECT a.*,
            (SELECT COUNT(*)::int FROM submissions s WHERE s.assessment_id = a.id) AS submission_count
       FROM assessments a
      WHERE a.workspace_token = $1
      ORDER BY a.created_at DESC`,
    [token]
  );
  return rows;
}

export async function getAssessment(token, id) {
  const { rows } = await pool.query(
    `SELECT a.*,
            (SELECT COUNT(*)::int FROM submissions s WHERE s.assessment_id = a.id) AS submission_count
       FROM assessments a
      WHERE a.workspace_token = $1 AND a.id = $2`,
    [token, String(id)]
  );
  return rows[0] || null;
}

export async function getAssessmentBySlug(slug) {
  const { rows } = await pool.query("SELECT * FROM assessments WHERE slug = $1", [String(slug)]);
  return rows[0] || null;
}

export async function createAssessment(token, data) {
  const title = String(data?.title ?? "").trim().slice(0, 140);
  if (!title) throw new Error("title is required");
  const questions = normalizeQuestions(data.questions);
  const id = newId(6);
  const slug = `${slugify(title)}-${newId(3)}`;
  await pool.query(
    `INSERT INTO assessments
       (id, workspace_token, slug, title, role, intro, time_limit_minutes, pass_percent, questions)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      id,
      token,
      slug,
      title,
      String(data.role ?? "").trim().slice(0, 140),
      String(data.intro ?? "").trim().slice(0, 2000),
      clamp(data.time_limit_minutes, 1, 180, 15),
      clamp(data.pass_percent, 0, 100, 60),
      JSON.stringify(questions),
    ]
  );
  return getAssessment(token, id);
}

// Only the fields present in `data` are changed. `questions`, if present, replaces the whole list.
export async function updateAssessment(token, id, data) {
  const has = (k) => data?.[k] !== undefined && data?.[k] !== null;
  if (has("title") && !String(data.title).trim()) throw new Error("title cannot be empty");
  if (has("status") && !["draft", "published"].includes(data.status)) {
    throw new Error("status must be 'draft' or 'published'");
  }
  const { rows } = await pool.query(
    `UPDATE assessments SET
        title = COALESCE($3, title),
        role = COALESCE($4, role),
        intro = COALESCE($5, intro),
        time_limit_minutes = COALESCE($6, time_limit_minutes),
        pass_percent = COALESCE($7, pass_percent),
        status = COALESCE($8, status),
        questions = COALESCE($9::jsonb, questions),
        updated_at = now()
      WHERE workspace_token = $1 AND id = $2
      RETURNING id`,
    [
      token,
      String(id),
      has("title") ? String(data.title).trim().slice(0, 140) : null,
      has("role") ? String(data.role).trim().slice(0, 140) : null,
      has("intro") ? String(data.intro).trim().slice(0, 2000) : null,
      has("time_limit_minutes") ? clamp(data.time_limit_minutes, 1, 180, 15) : null,
      has("pass_percent") ? clamp(data.pass_percent, 0, 100, 60) : null,
      has("status") ? data.status : null,
      has("questions") ? JSON.stringify(normalizeQuestions(data.questions)) : null,
    ]
  );
  if (!rows[0]) return null;
  return getAssessment(token, id);
}

export async function deleteAssessment(token, id) {
  const { rowCount } = await pool.query(
    "DELETE FROM assessments WHERE workspace_token = $1 AND id = $2",
    [token, String(id)]
  );
  return rowCount > 0;
}

// ---------- submissions ----------

export async function createSubmission(assessment, data) {
  const name = String(data?.name ?? "").trim().slice(0, 120);
  const email = String(data?.email ?? "").trim().toLowerCase().slice(0, 200);
  if (!name) throw new Error("Please enter your name");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Please enter a valid email");

  const given = data?.answers && typeof data.answers === "object" ? data.answers : {};
  const answers = {};
  for (const q of assessment.questions) {
    const a = given[q.id];
    if (a === undefined || a === null || a === "") continue;
    answers[q.id] = q.type === "text" ? String(a).slice(0, 2000) : Number(a);
  }
  const { score, max, percent } = scoreAnswers(assessment.questions, answers);
  const duration = Number.isFinite(Number(data?.duration_seconds))
    ? clamp(data.duration_seconds, 0, 86400, null)
    : null;

  try {
    const { rows } = await pool.query(
      `INSERT INTO submissions
         (id, assessment_id, candidate_name, candidate_email, answers, score, max_score, percent, passed, duration_seconds)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        newId(8),
        assessment.id,
        name,
        email,
        JSON.stringify(answers),
        score,
        max,
        percent,
        percent >= assessment.pass_percent,
        duration,
      ]
    );
    return rows[0];
  } catch (e) {
    if (e.code === "23505") throw new Error("This email has already submitted this test.");
    throw e;
  }
}

// Best candidates first: highest percent, then fastest, then earliest.
export async function listSubmissions(assessmentId) {
  const { rows } = await pool.query(
    `SELECT * FROM submissions
      WHERE assessment_id = $1
      ORDER BY percent DESC, duration_seconds ASC NULLS LAST, submitted_at ASC`,
    [assessmentId]
  );
  return rows;
}
