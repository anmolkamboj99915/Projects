import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import OpenAI from "openai";
import { Octokit } from "@octokit/rest";
import simpleGit from "simple-git";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const app = express();
const state = { running: false, stopRequested: false, job: null, logs: [], startedAt: null };
const required = ["OPENAI_API_KEY", "GITHUB_TOKEN", "DASHBOARD_PASSWORD"];
const missing = required.filter(k => !process.env[k]);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "100kb" }));
app.use(rateLimit({ windowMs: 60_000, limit: 100 }));
function authorized(req) {
  const pass = process.env.DASHBOARD_PASSWORD;
  const auth = req.headers.authorization || "";
  if (!pass || !auth.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(auth.slice(7)), expected = Buffer.from(pass);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}
app.use((req, res, next) => {
  if (["/health", "/", "/index.html"].includes(req.path)) return next();
  if (!authorized(req)) return res.status(401).json({ error: "Unauthorized" });
  next();
});
const log = (message, type = "info") => {
  state.logs.unshift({ at: new Date().toISOString(), type, message: String(message).slice(0, 1500) });
  state.logs = state.logs.slice(0, 250);
};
const validRepo = s => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s || "");
app.get("/health", (_req, res) => res.json({ ok: true, configured: missing.length === 0, missing }));
app.get("/api/status", (_req, res) => res.json({ ...state, logs: state.logs }));
app.post("/api/start", (req, res) => {
  if (missing.length) return res.status(503).json({ error: "Server setup incomplete", missing });
  if (state.running) return res.status(409).json({ error: "Already running" });
  const { repo, task, maxCycles = 5 } = req.body || {};
  if (!validRepo(repo) || typeof task !== "string" || task.trim().length < 10)
    return res.status(400).json({ error: "Provide owner/repository and a clear task (at least 10 characters)." });
  state.running = true; state.stopRequested = false; state.startedAt = new Date().toISOString();
  state.job = { repo, task: task.trim(), maxCycles: Math.min(10, Math.max(1, Number(maxCycles) || 5)), completed: 0 };
  log("Run started for " + repo);
  res.json({ ok: true, message: "Run started", maxCycles: state.job.maxCycles });
  runAgent().catch(e => log("Run failed: " + e.message, "error"))
    .finally(() => { state.running = false; state.job = null; log("Run finished"); });
});
app.post("/api/stop", (_req, res) => { state.stopRequested = true; log("Stop requested by user"); res.json({ ok: true }); });
async function runAgent() {
  const ai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const gh = new Octokit({ auth: process.env.GITHUB_TOKEN });
  const { repo, task, maxCycles } = state.job;
  const [owner, repoName] = repo.split("/");
  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), "autodev-"));
  const branch = "autodev/" + new Date().toISOString().replace(/[:.]/g, "-");
  try {
    const meta = await gh.repos.get({ owner, repo: repoName });
    const base = meta.data.default_branch || "main";
    const cloneUrl = `https://${encodeURIComponent(process.env.GITHUB_TOKEN)}@github.com/${repo}.git`;
    await simpleGit().clone(cloneUrl, workdir, ["--depth=1", "--branch", base]);
    const git = simpleGit(workdir); await git.checkoutLocalBranch(branch);
    let previous = "No changes yet.";
    for (let cycle = 1; cycle <= maxCycles && !state.stopRequested; cycle++) {
      const files = await listFiles(workdir);
      const candidates = files.filter(f => /\.(js|jsx|ts|tsx|py|html|css|json|md|java|go|rs)$/.test(f)).slice(0, 35);
      const snippets = [];
      for (const f of candidates.slice(0, 15)) {
        const p = path.join(workdir, f), st = await fs.stat(p);
        if (st.size <= 18000) snippets.push(`\n--- ${f} ---\n` + (await fs.readFile(p, "utf8")).slice(0, 7000));
      }
      log(`Cycle ${cycle}/${maxCycles}: analysing repository files.`);
      const prompt = `Act as a careful software engineer. User's project goal:\n${task}\nCycle ${cycle}/${maxCycles}. Previous result: ${previous}\nRepository file list:\n${files.slice(0, 180).join("\n")}\nSource excerpts:\n${snippets.join("\n").slice(0, 50000)}\nReturn ONLY JSON: {"summary":"...","patch":"unified git diff or empty string","next":"..."}.\nRules: preserve unrelated code; make one small coherent improvement; never add secrets; never make destructive changes; do not claim tests passed; patch must start with diff --git. If context is insufficient or no safe improvement exists, return empty patch.`;
      const result = await ai.responses.create({ model: process.env.OPENAI_MODEL || "gpt-4.1", input: prompt });
      const obj = parseJson(result.output_text || "");
      if (!obj) { log("Could not parse model output; stopping safely.", "error"); break; }
      if (!obj.patch?.trim()) { log("No safe patch proposed: " + (obj.summary || "no change")); break; }
      const patchFile = path.join(workdir, ".autodev.patch");
      await fs.writeFile(patchFile, obj.patch, "utf8");
      try { await git.raw(["apply", "--check", patchFile]); await git.raw(["apply", patchFile]); }
      catch (e) { log("Patch validation failed; no change committed: " + e.message, "error"); break; }
      await fs.rm(patchFile, { force: true });
      const status = await git.status();
      if (!status.files.length) { log("Patch made no changes; stopping."); break; }
      await git.raw(["diff", "--check"]); await git.add(status.files.map(f => f.path));
      await git.commit("autodev: " + String(obj.summary || "implementation").slice(0, 65));
      await git.push("origin", branch); state.job.completed = cycle;
      previous = `${obj.summary || "Change committed"}. Next: ${obj.next || "review remaining tasks"}`;
      log(`Cycle ${cycle} pushed to ${branch}: ${obj.summary || "change committed"}. Git diff check passed; project-specific tests still require review.`, "success");
    }
    const pr = await gh.pulls.create({ owner, repo: repoName, title: "Autonomous development: " + task.slice(0, 65), head: branch, base,
      body: "Automated bounded development run. Review the diff and run project-specific tests before merging. This agent does not merge or deploy changes."
    }).catch(e => { log("Could not create PR: " + e.message, "error"); return null; });
    if (pr) log("Pull request opened: " + pr.data.html_url, "success");
  } finally { await fs.rm(workdir, { recursive: true, force: true }).catch(() => {}); }
}
async function listFiles(root) {
  const result = [];
  async function walk(dir) {
    for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
      if ([".git", "node_modules", "dist", "build", ".next", "vendor"].includes(ent.name)) continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(p); else result.push(path.relative(root, p));
      if (result.length >= 250) return;
    }
  }
  await walk(root); return result;
}
function parseJson(s) {
  const cleaned = s.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(cleaned); } catch { return null; }
}
app.use(express.static("public"));
const port = Number(process.env.PORT || 10000);
app.listen(port, "0.0.0.0", () => console.log("Autonomous Development Agent listening on " + port));
