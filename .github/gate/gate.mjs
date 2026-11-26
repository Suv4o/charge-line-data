// The merge gate: runs after the reviewer (the review workflow's `merge_gate` job), reads everything about the pull
// request, asks Jev, and then merges it, leaves it for the owner, or (in shadow and practice) says which it would
// have done. The decisions are in lib.mjs. No dependencies: Node's own fetch.
//
// Environment: GITHUB_REPOSITORY, PR_NUMBER, HEAD_SHA, GH_TOKEN (the Charge Line Agent app's token for this repo),
// OPENROUTER_API_KEY, AUTO_MERGE (off | shadow | on; anything else is shadow), GH_AW_AGENT_OUTPUT (the reviewer's
// safe outputs), GH_AW_DETECTION_CONCLUSION (gh-aw's threat detection), GH_AW_SAFE_OUTPUTS_STAGED, GITHUB_SERVER_URL, GITHUB_RUN_ID, GITHUB_STEP_SUMMARY.
// GATE_DRY_RUN=1 (for trying it from a laptop) reads everything, writes nothing, and also takes a closed PR.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import {
  checkState,
  combineCalls,
  dataFindings,
  decide,
  diffData,
  hardRuleFailures,
  jevFailures,
  jevState,
  JEV_QUESTIONS,
  MARKER,
  matchesAny,
  mergeDangerFailures,
  parseVerdict,
  readJev,
  renderComment,
  reviewFailures,
  sizeWords,
  tripwires,
  writerCall,
} from "./lib.mjs";

const env = process.env;
const [owner, repo] = (env.GITHUB_REPOSITORY ?? "").split("/");
const number = Number(env.PR_NUMBER);
const headSha = env.HEAD_SHA;
const runUrl = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
const config = JSON.parse(readFileSync(new URL(`./config/${repo}.json`, import.meta.url), "utf8"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const dryRun = env.GATE_DRY_RUN === "1";

async function github(path, { method = "GET", body, raw = false } = {}) {
  if (dryRun && method !== "GET") {
    console.log(`(dry run) ${method} ${path}${body?.labels ? ` ${JSON.stringify(body.labels)}` : ""}${body?.body ? `\n${body.body}` : ""}`);
    return null;
  }
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (response.ok) return raw ? response.text() : response.status === 204 ? null : response.json();
    if (attempt < 3 && (response.status >= 500 || response.status === 429)) {
      await sleep(5_000 * attempt);
      continue;
    }
    const error = new Error(`GitHub ${method} ${path.split("?")[0]}: ${response.status}`);
    error.status = response.status;
    error.detail = (await response.text()).slice(0, 300);
    throw error;
  }
}

async function allPages(path, max = 30) {
  const items = [];
  for (let page = 1; page <= max; page++) {
    const batch = await github(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const list = Array.isArray(batch) ? batch : batch.check_runs ?? [];
    items.push(...list);
    if (list.length < 100) break;
  }
  return items;
}

/** Waits for the required checks on the head commit, up to the repo's limit (Xcode Cloud takes a while). */
async function waitForChecks(wait) {
  const deadline = Date.now() + (wait ? config.checkTimeoutMinutes * 60_000 : 0);
  for (;;) {
    const runs = await allPages(`/repos/${owner}/${repo}/commits/${headSha}/check-runs?filter=latest`, 5);
    const state = checkState(config.requiredChecks, runs);
    if (state.state !== "pending" || Date.now() >= deadline) return state;
    await sleep(30_000);
  }
}

/** The data files at a commit, parsed; null when the file isn't there. */
async function dataAt(path, ref) {
  try {
    return JSON.parse(await github(`/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}?ref=${ref}`, { raw: true }));
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

/** Today's date in Melbourne, for the daily limit. */
function melbourneDate(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

async function brakeFailures() {
  const failures = [];
  const today = melbourneDate();
  const merged = await github(`/search/issues?q=${encodeURIComponent(`repo:${owner}/${repo} is:pr is:merged label:auto-merged merged:>=${today}`)}`);
  if (merged.total_count >= config.maxAutoMergesPerDay) {
    failures.push(`${merged.total_count} pull requests were already auto-merged today (the limit is ${config.maxAutoMergesPerDay})`);
  }
  const since = new Date(Date.now() - config.revertPauseDays * 86_400_000).toISOString();
  const commits = await allPages(`/repos/${owner}/${repo}/commits?sha=${config.baseBranch}&since=${since}`, 3);
  const revert = commits.find((commit) => commit.commit.message.startsWith('Revert "'));
  if (revert) {
    failures.push(`A change was reverted on ${revert.commit.committer.date.slice(0, 10)}: auto-merge pauses for ${config.revertPauseDays} days after a revert`);
  }
  return failures;
}

async function askJev(state) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(config.jev.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: config.jev.model, state, questions: JEV_QUESTIONS }),
      signal: AbortSignal.timeout(60_000),
    });
    if (response.ok) return response.json();
    if (attempt < 3 && (response.status >= 500 || response.status === 429)) {
      await sleep(5_000 * attempt);
      continue;
    }
    throw new Error(`Jev answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
}

async function upsertComment(body) {
  const comments = await allPages(`/repos/${owner}/${repo}/issues/${number}/comments`, 10);
  const mine = comments.find((comment) => comment.body?.startsWith(MARKER));
  if (mine) await github(`/repos/${owner}/${repo}/issues/comments/${mine.id}`, { method: "PATCH", body: { body } });
  else await github(`/repos/${owner}/${repo}/issues/${number}/comments`, { method: "POST", body: { body } });
}

function summary(text) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
  console.log(text);
}

async function main() {
  const pr = await github(`/repos/${owner}/${repo}/pulls/${number}`);
  if (pr.state !== "open" && !dryRun) return summary(`#${number} is ${pr.state}: nothing to do.`);
  if (pr.head.sha !== headSha && !dryRun) return summary(`#${number} has a newer commit than the one reviewed: the run for that commit decides.`);
  const practice = pr.labels.some((label) => label.name === "gate-practice");
  const requested = ["off", "shadow", "on"].includes(env.AUTO_MERGE) ? env.AUTO_MERGE : "shadow";
  if (requested === "off" && !practice) return summary("AUTO_MERGE is off: the gate doesn't run.");
  const mode = practice ? "practice" : env.GH_AW_SAFE_OUTPUTS_STAGED === "true" ? "shadow" : requested;

  const files = await allPages(`/repos/${owner}/${repo}/pulls/${number}/files`);
  const agentOutput = env.GH_AW_AGENT_OUTPUT && existsSync(env.GH_AW_AGENT_OUTPUT) ? JSON.parse(readFileSync(env.GH_AW_AGENT_OUTPUT, "utf8")) : { items: [] };
  const { verdict, problems: verdictProblems } = parseVerdict(agentOutput);
  const writer = writerCall(pr.body ?? "");
  const writerProblems = !writer.found
    ? ["The pull request has no Merge Danger section"]
    : !writer.door || !writer.blast
      ? ["The writer's Merge Danger call can't be read (door: one-way or two-way; blast radius: tiny, contained, wide or critical)"]
      : [];

  const hard = hardRuleFailures({ config, pr, files, practice });
  // gh-aw's threat detection read the reviewer's output: anything but a clean pass sends it to the owner
  const detection = env.GH_AW_DETECTION_CONCLUSION;
  const detectionProblems = dryRun || detection === "success" ? [] : [`Threat detection didn't pass cleanly (${detection || "no result"})`];
  const wires = tripwires(files, config.tripwires);
  let data = [];
  let dataNote;
  let size;
  if (config.kind === "data") {
    const diffs = {};
    for (const [path, listKey] of Object.entries(config.dataFiles)) {
      if (!files.some((file) => file.filename === path)) continue;
      diffs[path] = diffData(await dataAt(path, pr.base.sha), await dataAt(path, headSha), listKey);
    }
    const findings = dataFindings(diffs, config);
    data = findings.failures;
    wires.push(...findings.wires);
    dataNote = Object.entries(diffs).map(([path, diff]) =>
      `${path}: ${diff.added.length > 0 ? `adds ${diff.added.length === 1 ? "one entry" : "several entries"}` : "adds nothing"}, ` +
      `${diff.changed.length > 0 ? `changes ${diff.changed.length === 1 ? "one entry" : diff.changed.length <= 3 ? "a few entries" : "several entries"}` : "changes nothing"}` +
      `${diff.topLevel.length > 0 ? `, and changes the top-level ${diff.topLevel.join(", ")}` : ""}`,
    ).join("; ");
    size = findings.entries <= 1 ? "one entry" : findings.entries <= 3 ? "a few entries" : "several entries";
  } else {
    const code = files.filter((file) => !matchesAny(file.filename, config.testFiles));
    const lines = code.reduce((sum, file) => sum + file.additions + file.deletions, 0);
    size = sizeWords(lines, files.length);
  }

  const combined = combineCalls({ writer, reviewer: verdict ?? {}, wires });
  const danger = mergeDangerFailures(combined);
  const review = verdict ? reviewFailures(verdict, config) : [];
  const brakes = mode === "practice" ? [] : await brakeFailures();

  // Wait for the checks only when nothing else has already sent it to the owner
  const others = [...hard, ...detectionProblems, ...verdictProblems, ...writerProblems, ...danger, ...review, ...data, ...brakes];
  const checks = await waitForChecks(others.length === 0);
  const checkFailures =
    checks.state === "passed" ? [] : checks.state === "failed" ? [`A required check failed: ${checks.detail.join(", ")}`] : [`Required checks didn't finish: ${checks.detail.join(", ")}`];
  const checkWords = checks.state === "passed" ? "every required check passed" : checks.state === "failed" ? "a required check failed" : "the required checks hadn't finished";

  let jev = null;
  let jevProblems = [];
  if (verdict) {
    try {
      const answer = await askJev(jevState({ config, pr, writer, verdict, wires, combined, checks: checkWords, size, dataNote }));
      jev = readJev(answer.answers);
      jevProblems = jevFailures(jev, config.jev.thresholds);
      summary(`Jev (${answer.model ?? config.jev.model}): ${JSON.stringify(answer.answers)}`);
    } catch (error) {
      jevProblems = [`Jev didn't answer (${error.message})`];
    }
  }

  const decision = decide({ hard, detectionProblems, verdictProblems, writerProblems, danger, review, data, brakes, checkFailures, jevProblems });

  if (mode === "on" && decision.merge) {
    // GitHub may still be working out mergeability; the merge itself is pinned to the reviewed commit
    let fresh = await github(`/repos/${owner}/${repo}/pulls/${number}`);
    for (let i = 0; i < 6 && fresh.mergeable === null; i++) {
      await sleep(10_000);
      fresh = await github(`/repos/${owner}/${repo}/pulls/${number}`);
    }
    if (fresh.head.sha !== headSha && !dryRun) decision.reasons.push("A newer commit arrived while the gate ran");
    else if (fresh.mergeable === false) decision.reasons.push("It has conflicts with the base branch");
    decision.merge = decision.reasons.length === 0;
  }

  if (mode === "on" && decision.merge) {
    try {
      await github(`/repos/${owner}/${repo}/pulls/${number}/merge`, {
        method: "PUT",
        body: { merge_method: "squash", sha: headSha, commit_title: `${pr.title} (#${number})`, commit_message: `Auto-merged by the merge gate: ${runUrl}` },
      });
    } catch (error) {
      decision.merge = false;
      decision.reasons.push(`GitHub refused the merge (${error.status}: ${error.detail ?? error.message})`);
    }
  }

  if (mode === "on") {
    await github(`/repos/${owner}/${repo}/issues/${number}/labels`, { method: "POST", body: { labels: [decision.merge ? "auto-merged" : "needs-human"] } });
  }
  await upsertComment(
    renderComment({ mode, decision, writer, verdict, wires, combined, jev, checks: checkWords, runUrl, model: config.reviewerModel, jevModel: config.jev.model }),
  );

  summary(`\n## Merge gate: ${decision.merge ? (mode === "on" ? "merged" : "would merge") : "needs the owner"} (${mode})\n`);
  summary(JSON.stringify({ mode, head: headSha, combined, jev, reasons: decision.reasons }, null, 2));
}

main().catch(async (error) => {
  console.error(error);
  try {
    await upsertComment(`${MARKER}\n### Merge gate\n\n⚠️ The gate couldn't finish (${error.message}), so this pull request needs you.\n\n<sub>[Gate run](${runUrl})</sub>`);
    if (env.AUTO_MERGE === "on") await github(`/repos/${owner}/${repo}/issues/${number}/labels`, { method: "POST", body: { labels: ["needs-human"] } });
  } catch {
    // Nothing more to do: the failed job shows on the pull request
  }
  process.exitCode = 1;
});
