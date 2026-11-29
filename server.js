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

const required = ["OPENAI_API_KEY", "GITHUB_TOKEN", "DASHBOARD_PASSWORD"];
const missing = required.filter(k => !process.env[k]);
const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "100kb" }));
app.use(rateLimit({ windowMs: 60_000, limit: 120 }));
app.use((req, res, next) => {
  if (req.path === "/health") return next();
  const auth = req.headers.authorization || "";
  const expected = "Bearer " + (process.env.DASHBOARD_PASSWORD || "");
  if (!process.env.DASHBOARD_PASSWORD || !crypto.timingSafeEqual(Buffer.from(auth.padEnd(expected.length)), Buffer.from(expected))) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
});

const state = { running: false, stopRequested: false, job: null, logs: [], startedAt: null };
const log = (message, type = "info") => {
  state.logs.unshift({ at: new Date().toISOString(), type, message: String(message).slice(0, 2000) });
  state.logs = state.logs.slice(0, 300);
};
const validRepo = value => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value || "");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

app.get("/health", (_req, res) => res.json({ ok: true, configured: missing.length === 0, missing }));
app.get("/api/status", (_req, res) => res.json({ ...state, logs: state.logs }));
app.post("/api/start", async (req, res) => {
  if (missing.length) return res.status(503).json({ error: "Server setup incomplete", missing });
  if (state.running) return res.status(409).json({ error: "Already running" });
  const { repo, task, maxCycles = 8 } = req.body || {};
  if (!validRepo(repo) || typeof task !== "string" || task.trim().length < 10) return res.status(400).json({ error: "Provide repo as owner/name and a task of at least 10 characters." });
  const cycles = Math.min(20, Math.max(1, Number(maxCycles) || 8));
  state.running = true; state.stopRequested = false; state.startedAt = new Date().toISOString();
  state.job = { repo, task: task.trim(), maxCycles: cycles, completed: 0 };
  log("Autonomous run started for " + repo);
  res.json({ ok: true, message: "Run started", maxCycles: cycles });
  runAgent().catch(err => log("Fatal: " + err.message, "error")).finally(() => { state.running = false; state.job = null; log("Run stopped"); });
});
app.post("/api/stop", (_req, res) => { state.stopRequested = true; log("Stop requested"); res.json({ ok: true }); });

async function runAgent() {
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN });
  const { repo, task, maxCycles } = state.job;
  const [owner, repoName] = repo.split("/");
  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), "autodev-"));
  const branch = "autodev/" + new Date().toISOString().replace(/[:.]/g, "-");
  let previous = "No changes have been made yet.";
  try {
    await octokit.repos.get({ owner, repo: repoName });
    const git = simpleGit();
    const tokenUrl = "https://" + encodeURIComponent(process.env.GITHUB_TOKEN) + "@github.com/" + repo + ".git";
    await git.clone(tokenUrl, workdir, ["--depth=1"]);
    const projectGit = simpleGit(workdir);
    await projectGit.checkoutLocalBranch(branch);
    for (let cycle = 1; cycle <= maxCycles && !state.stopRequested; cycle++) {
      log("Cycle " + cycle + "/" + maxCycles + ": analysing project and preparing next change.");
      const tree = await listFiles(workdir);
      const prompt = `You are an autonomous software engineer. Work only on the user's goal: ${task}
Cycle: ${cycle}/${maxCycles}
Previous cycle: ${previous}
Project files (paths): ${tree.slice(0, 250).join(", ")}
Inspect source files by asking for changes based on the project context already provided. Return ONLY valid JSON:
{"summary":"specific change and rationale","patch":"unified diff starting with diff --git, or empty string if no safe useful change","next":"next concrete improvement"}
Rules: preserve unrelated code; never add secrets; never modify CI/deployment secrets; avoid destructive migrations; make one coherent small change; do not claim tests passed unless verified.`;
      const response = await openai.responses.create({ model: process.env.OPENAI_MODEL || "gpt-4.1", input: prompt });
      const raw = response.output_text || "";
      const parsed = extractJson(raw);
      if (!parsed) { log("Model returned invalid structured output; stopping safely.", "error"); break; }
      if (!parsed.patch || !parsed.patch.trim()) { log("No safe patch proposed: " + parsed.summary); break; }
      const patchPath = path.join(workdir, ".autodev.patch");
      await fs.writeFile(patchPath, parsed.patch, "utf8");
      try {
        await projectGit.raw(["apply", "--whitespace=nowarn", patchPath]);
      } catch (err) {
        log("Patch did not apply cleanly; stopping to avoid unrelated edits: " + err.message, "error");
        break;
      }
      await fs.rm(patchPath, { force: true });
      const status = await projectGit.status();
      if (!status.files.length) { log("Patch produced no changes; stopping."); break; }
      const pkg = await exists(path.join(workdir, "package.json"));
      const pyproject = await exists(path.join(workdir, "pyproject.toml"));
      let testResult = "No standard test command detected; review required.";
      if (pkg) {
        const packageJson = JSON.parse(await fs.readFile(path.join(workdir, "package.json"), "utf8"));
        if (packageJson.scripts?.test && !packageJson.scripts.test.includes("watch")) {
          const result = await projectGit.raw(["--no-pager", "diff", "--check"]);
          testResult = result === "" ? "Git diff whitespace check passed; project tests were not executed in sandbox." : result;
        }
      } else if (pyproject) {
        testResult = "Python project detected; automated tests not executed by this hosted worker.";
      }
      await projectGit.add(status.files.map(f => f.path));
      await projectGit.commit("autodev: " + String(parsed.summary || "implementation").slice(0, 65));
      await projectGit.push("origin", branch);
      log("Cycle " + cycle + " committed and pushed. " + parsed.summary + " | " + testResult, "success");
      state.job.completed = cycle;
      previous = parsed.summary + ". Next: " + (parsed.next || "review remaining project improvements");
      if (cycle < maxCycles) await sleep(2500);
    }
    const compare = await octokit.repos.compareCommitsWithBasehead({ owner, repo: repoName, basehead: "main..." + branch });
    if (compare.data.ahead_by > 0) {
      const pr = await octokit.pulls.create({ owner, repo: repoName, title: "Autonomous development: " + task.slice(0, 65), head: branch, base: "main", body: "Automated changes generated in bounded cycles. Review all code and run project-specific tests before merging. This agent does not merge automatically." });
      log("Pull request created: " + pr.data.html_url, "success");
    } else log("No commits to propose.");
  } finally {
    await fs.rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}
async function listFiles(root) {
  const out = [];
  async function walk(dir) {
    for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
      if ([".git", "node_modules", "dist", "build", ".next"].includes(ent.name)) continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(p); else out.push(path.relative(root, p));
      if (out.length >= 300) return;
    }
  }
  await walk(root); return out;
}
async function exists(p) { try { await fs.access(p); return true; } catch { return false; } }
function extractJson(text) {
  try { return JSON.parse(text.trim().replace(/^\`\`\`(?:json)?\s*/i, "").replace(/\s*\`\`\`$/, "")); } catch { return null; }
}
app.use(express.static("public"));
const port = Number(process.env.PORT || 10000);
app.listen(port, "0.0.0.0", () => console.log("Autonomous Development Agent listening on " + port));
