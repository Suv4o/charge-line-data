// The merge gate's decisions, as plain functions with no I/O. gate.mjs does the GitHub and Jev calls; lib.test.mjs
// tests these. The same file is in charge-line-server, charge-line-app and charge-line-data: only config.json
// differs between them.
//
// An agent's pull request merges without the owner only when every layer says so:
//   1. hard rules: who opened it, which files, how big, tests, checks, brakes;
//   2. Merge Danger (Matt Pocock's `pr` skill): the door (one-way or two-way) and the blast radius, called three
//      times (the writing agent in the PR body, the tripwires here, the reviewing model) with the most cautious
//      call winning;
//   3. the reviewer's findings;
//   4. Jev's probabilities over the same questions.
// Anything else goes to the owner, with the reasons.

export const DOORS = ["two_way", "one_way"];
export const BLASTS = ["tiny", "contained", "wide", "critical"];
export const SEVERITIES = ["blocker", "major", "minor", "nit"];
export const MARKER = "<!-- merge-gate -->";

// ---- Paths ------------------------------------------------------------------------------------------------------

// A glob as a RegExp: `*` stays inside one folder, `**` crosses folders, and `a/**/b` also matches `a/b` (unlike
// gh-aw's allowed-files, which keeps the "/" after "**").
export function globToRegExp(glob) {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

export function matchesAny(path, globs = []) {
  return globs.some((glob) => globToRegExp(glob).test(path));
}

/** Every path a file in the pull request touches: both sides of a rename count. */
export function touchedPaths(files) {
  return files.flatMap((file) => (file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]));
}

/** The added and removed lines of a file's patch, without the "+"/"-" marks' file headers. */
export function changedLines(patch = "") {
  return patch
    .split("\n")
    .filter((line) => (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---"));
}

// ---- Merge Danger -----------------------------------------------------------------------------------------------

function normaliseDoor(text) {
  const match = /\b(one|two)[\s-]?way\b/i.exec(text ?? "");
  return match ? `${match[1].toLowerCase()}_way` : null;
}

function normaliseBlast(text) {
  const word = (text ?? "").trim().toLowerCase().replace(/[^a-z]/g, "");
  return BLASTS.includes(word) ? word : null;
}

/**
 * The writing agent's call, from its pull request body:
 *
 *   ## Merge Danger
 *   **Door:** two-way
 *   **Blast Radius:** tiny
 *   <ramifications>
 */
export function writerCall(body = "") {
  const after = (body ?? "").split(/^#{2,3}[ \t]+Merge Danger[ \t]*$/im)[1];
  if (after === undefined) return { door: null, blast: null, reason: "", found: false };
  const section = after.split(/^#{1,3}[ \t]+\S/m)[0];
  const door = /\*\*Door:?\*\*:?\s*([^\n]+)/i.exec(section);
  const blast = /\*\*Blast Radius:?\*\*:?\s*([^\n]+)/i.exec(section);
  const reason = section
    .replace(/\*\*Door:?\*\*:?[^\n]*/i, "")
    .replace(/\*\*Blast Radius:?\*\*:?[^\n]*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
  return {
    door: normaliseDoor(door?.[1]),
    blast: normaliseBlast(blast?.[1]?.split(/[\s,.;(]/)[0]),
    reason,
    found: true,
  };
}

/**
 * The tripwires that fire on this pull request. A tripwire names paths, and optionally a pattern that must appear
 * in the changed lines of those paths; it sets a floor for the door, the blast radius, or both.
 */
export function tripwires(files, rules = []) {
  const fired = [];
  for (const rule of rules) {
    const hit = files.find((file) => {
      const paths = file.previous_filename ? [file.filename, file.previous_filename] : [file.filename];
      if (!paths.some((path) => matchesAny(path, rule.paths))) return false;
      if (!rule.lines) return true;
      const pattern = new RegExp(rule.lines, "m");
      return changedLines(file.patch).some((line) => pattern.test(line));
    });
    if (hit) fired.push({ door: rule.door ?? null, blast: rule.blast ?? null, reason: rule.reason, file: hit.filename });
  }
  return fired;
}

/**
 * The most cautious of the calls: a one-way call from anyone makes it one-way, and the widest blast radius wins. The
 * writer's and the reviewer's calls are required: if either is missing, the door is unknown.
 */
export function combineCalls({ writer, reviewer, wires = [] }) {
  const required = [writer, reviewer];
  const all = [...required, ...wires];
  let door;
  if (all.some((call) => call?.door === "one_way")) door = "one_way";
  else if (required.every((call) => call?.door === "two_way")) door = "two_way";
  else door = "unknown";
  let blast;
  if (required.some((call) => !call?.blast)) blast = "unknown";
  else blast = BLASTS[Math.max(...all.filter((call) => call?.blast).map((call) => BLASTS.indexOf(call.blast)))];
  const agree = writer?.door === reviewer?.door && writer?.blast === reviewer?.blast;
  return { door, blast, agree };
}

// ---- The reviewer's verdict -------------------------------------------------------------------------------------

/** The reviewer's `review_verdict` from gh-aw's agent output (the last one, if it sent several). */
export function parseVerdict(agentOutput) {
  const items = (agentOutput?.items ?? []).filter((item) => item?.type === "review_verdict");
  const item = items.at(-1);
  if (!item) return { verdict: null, problems: ["The reviewer sent no verdict"] };
  const problems = [];
  if (!DOORS.includes(item.door)) problems.push(`The reviewer's door "${item.door}" isn't one-way or two-way`);
  if (!BLASTS.includes(item.blast_radius)) problems.push(`The reviewer's blast radius "${item.blast_radius}" isn't on the scale`);
  let findings = [];
  try {
    findings = item.findings ? JSON.parse(item.findings) : [];
    if (!Array.isArray(findings)) throw new Error("not a list");
    findings = findings.map((finding) => ({
      severity: SEVERITIES.includes(finding?.severity) ? finding.severity : "major",
      category: String(finding?.category ?? "other").slice(0, 40),
      title: String(finding?.title ?? "").slice(0, 200),
    }));
  } catch {
    problems.push("The reviewer's findings weren't a readable list");
  }
  const count = (value) => (Number.isInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null);
  return {
    verdict: {
      door: item.door,
      doorReason: String(item.door_reason ?? "").slice(0, 600),
      blast: item.blast_radius,
      blastReason: String(item.blast_reason ?? "").slice(0, 600),
      ramifications: String(item.ramifications ?? "").slice(0, 800),
      writerCall: item.writer_call,
      findings,
      tests: item.tests,
      scope: item.scope,
      factsConfirmed: count(item.facts_confirmed),
      factsUnconfirmed: count(item.facts_unconfirmed),
      summary: String(item.summary ?? "").slice(0, 1200),
    },
    problems,
  };
}

/** What in the review stops an unattended merge. */
export function reviewFailures(verdict, config) {
  const failures = [];
  const serious = verdict.findings.filter((finding) => finding.severity === "blocker" || finding.severity === "major");
  for (const finding of serious) failures.push(`The reviewer found a ${finding.severity} problem: ${finding.title}`);
  if (verdict.writerCall === "disagrees") failures.push("The reviewer disagrees with the writer's Merge Danger call");
  if (verdict.scope !== "only_the_fix") failures.push("The reviewer says the change does more than the pull request says");
  if (config.kind === "code" && verdict.tests !== "meaningful") {
    failures.push(`The reviewer calls the tests ${String(verdict.tests ?? "unassessed").replace(/_/g, " ")}`);
  }
  if (config.kind === "data") {
    if (verdict.factsUnconfirmed === null || verdict.factsUnconfirmed > 0) {
      failures.push(`The reviewer couldn't confirm ${verdict.factsUnconfirmed ?? "some"} changed value(s) against their sources`);
    }
    if (!verdict.factsConfirmed) failures.push("The reviewer confirmed no changed value against a source");
  }
  return failures;
}

// ---- Hard rules -------------------------------------------------------------------------------------------------

/** The rules no model can argue with. `practice` is a `gate-practice` pull request from the owner. */
export function hardRuleFailures({ config, pr, files, practice }) {
  const failures = [];
  const labels = (pr.labels ?? []).map((label) => label.name);
  const author = pr.user?.login;
  if (practice) {
    if (!config.practiceAuthors.includes(author)) failures.push(`Practice pull requests come from the owner, not ${author}`);
  } else {
    if (!config.agentAuthors.includes(author)) failures.push(`Opened by ${author}, not one of the agents`);
    if (!config.titlePrefixes.some((prefix) => pr.title.startsWith(prefix))) failures.push("The title has no agent prefix");
  }
  if (pr.base?.ref !== config.baseBranch) failures.push(`It targets ${pr.base?.ref}, not ${config.baseBranch}`);
  if (pr.draft) failures.push("It's a draft");
  if (labels.includes("needs-human")) failures.push("It's labelled needs-human");
  if (files.length === 0) failures.push("It changes no files");
  if (files.length >= 3000) failures.push("GitHub can't list all its files");

  for (const path of touchedPaths(files)) {
    if (matchesAny(path, config.protectedFiles)) failures.push(`It changes a protected file: ${path}`);
    else if (!matchesAny(path, config.allowedFiles)) failures.push(`It changes a file outside the allowed list: ${path}`);
  }

  if (config.kind === "code") {
    const tests = files.filter((file) => matchesAny(file.filename, config.testFiles));
    const code = files.filter((file) => !matchesAny(file.filename, config.testFiles));
    if (tests.length === 0) failures.push("It changes no test");
    const lines = code.reduce((sum, file) => sum + (file.additions ?? 0) + (file.deletions ?? 0), 0);
    if (lines > config.maxChangedLines) failures.push(`It changes ${lines} lines of code (the limit is ${config.maxChangedLines})`);
    if (files.length > config.maxFiles) failures.push(`It changes ${files.length} files (the limit is ${config.maxFiles})`);
  }
  return failures;
}

/** The required checks on the head commit: each must have passed, from the app expected to run it. */
export function checkState(required, checkRuns) {
  const missing = [];
  const pending = [];
  const failed = [];
  for (const { name, appId } of required) {
    const runs = checkRuns.filter((run) => run.name === name);
    const impostors = runs.filter((run) => run.app?.id !== appId);
    if (impostors.length > 0) {
      failed.push(`${name} (reported by an unexpected app)`);
      continue;
    }
    if (runs.length === 0) missing.push(name);
    else if (runs.some((run) => run.status !== "completed")) pending.push(name);
    else if (runs.some((run) => run.conclusion !== "success")) failed.push(`${name} (${runs.find((run) => run.conclusion !== "success").conclusion})`);
  }
  if (failed.length > 0) return { state: "failed", detail: failed };
  if (missing.length > 0 || pending.length > 0) return { state: "pending", detail: [...missing, ...pending] };
  return { state: "passed", detail: required.map((check) => check.name) };
}

// ---- Data (charge-line-data) ------------------------------------------------------------------------------------

const PRICE_FIELD = /PerKWh$/;

/** What changed between two copies of vehicles.json or networks.json, entry by entry. */
export function diffData(base, head, listKey) {
  const before = new Map((base?.[listKey] ?? []).map((entry) => [entry.id, entry]));
  const after = new Map((head?.[listKey] ?? []).map((entry) => [entry.id, entry]));
  const added = [...after.keys()].filter((id) => !before.has(id));
  const removed = [...before.keys()].filter((id) => !after.has(id));
  const changed = [];
  for (const [id, entry] of after) {
    const old = before.get(id);
    if (!old) continue;
    const fields = [];
    for (const key of new Set([...Object.keys(old), ...Object.keys(entry)])) {
      if (JSON.stringify(old[key]) === JSON.stringify(entry[key])) continue;
      const from = old[key];
      const to = entry[key];
      const change = { field: key, from, to };
      if (typeof from === "number" && typeof to === "number" && from !== 0) change.ratio = to / from;
      fields.push(change);
    }
    if (fields.length > 0) changed.push({ id, fields });
  }
  const topLevel = Object.keys({ ...base, ...head }).filter(
    (key) => key !== listKey && key !== "updated" && JSON.stringify(base?.[key]) !== JSON.stringify(head?.[key]),
  );
  return { added, removed, changed, topLevel };
}

/** The data rules and the data tripwires: new ids are permanent, so they're one-way doors. */
export function dataFindings(diffs, config) {
  const failures = [];
  const wires = [];
  let entries = 0;
  for (const [file, diff] of Object.entries(diffs)) {
    entries += diff.added.length + diff.changed.length;
    if (diff.removed.length > 0) failures.push(`${file}: ${diff.removed.length} entr${diff.removed.length === 1 ? "y" : "ies"} removed`);
    if (diff.added.length > 0) {
      wires.push({ door: "one_way", blast: "contained", reason: `${file}: new id${diff.added.length === 1 ? "" : "s"} ${diff.added.join(", ")} (ids are permanent)`, file });
    }
    if (diff.topLevel.length > 0) {
      wires.push({ door: diff.topLevel.includes("schemaVersion") ? "one_way" : null, blast: "wide", reason: `${file}: top-level ${diff.topLevel.join(", ")} changed (affects every entry)`, file });
    }
    for (const entry of diff.changed) {
      for (const change of entry.fields) {
        if (change.field === "id") failures.push(`${file}: ${entry.id} changed its id`);
        if (PRICE_FIELD.test(change.field) && change.ratio !== undefined && Math.abs(change.ratio - 1) > config.maxPriceChange) {
          failures.push(`${file}: ${entry.id} ${change.field} moved ${Math.round((change.ratio - 1) * 100)}% (the limit is ±${Math.round(config.maxPriceChange * 100)}%)`);
        }
      }
    }
  }
  if (entries > config.maxChangedEntries) failures.push(`It changes ${entries} entries (the limit is ${config.maxChangedEntries})`);
  if (entries === 0 && !Object.values(diffs).some((diff) => diff.topLevel.length > 0)) failures.push("No entry changed");
  return { failures, wires, entries };
}

// ---- Jev -------------------------------------------------------------------------------------------------------

/** Sizes as words: Jev can't count. */
export function sizeWords(lines, files) {
  const size = lines <= 10 ? "very small" : lines <= 30 ? "small" : lines <= 80 ? "medium" : "large";
  return `${size} (${files === 1 ? "one file" : files <= 3 ? "a few files" : "several files"})`;
}

const words = (value) => String(value ?? "").replace(/_/g, " ");

/** The state Jev judges: words only, never code. */
export function jevState({ config, pr, writer, verdict, wires, combined, checks, size, dataNote }) {
  return {
    repository: config.describe,
    "one-way doors in this repository": config.oneWayDoors,
    "what the pull request says it does": pr.title.replace(/^\[[^\]]+\]\s*/, ""),
    "what the reviewer says the change does": verdict.summary,
    "the writing agent's Merge Danger call": writer.found
      ? { door: words(writer.door ?? "not given"), "blast radius": writer.blast ?? "not given", reasons: writer.reason || "none given" }
      : "none given",
    "the reviewing model's Merge Danger call": {
      door: words(verdict.door),
      "why that door": verdict.doorReason,
      "blast radius": verdict.blast,
      "why that blast radius": verdict.blastReason,
      "what could happen after a revert or if it's wrong": verdict.ramifications || "nothing said",
      "does the reviewer agree with the writer": words(verdict.writerCall),
    },
    "rule tripwires that fired": wires.length > 0 ? wires.map((wire) => wire.reason) : "none",
    "the most cautious call": `${words(combined.door)}, ${combined.blast}`,
    "the reviewer's findings": verdict.findings.length > 0 ? verdict.findings.map((finding) => `${finding.severity}, ${finding.category}: ${finding.title}`) : "none",
    tests: config.kind === "code" ? `the reviewer calls them ${words(verdict.tests)}` : "not applicable (data)",
    "does the change stay within what the pull request says": verdict.scope === "only_the_fix" ? "yes" : "no",
    "automated checks": checks,
    "size of the change": size,
    ...(dataNote ? { "the data changes": dataNote } : {}),
  };
}

export const JEV_QUESTIONS = {
  door: {
    type: "choice",
    instructions:
      "Judge the change as if it has shipped and was reverted the next day. Would the old code cope with everything it left behind, with nothing exposed that wasn't exposed before?",
    criteria: {
      two_way: "Yes: the old code handles everything it left behind. It may have served more requests, stored more records in the same format, or sent the same data to the same service in more cases.",
      one_way: "No: it left something the old code can't handle or a revert can't take back: data in a new or changed stored or saved format, deleted data, personal data sent somewhere new or in more detail, a new permanent id, something logged that shouldn't be, or a response shape released apps now rely on.",
      cannot_tell: "The information given isn't enough to tell.",
    },
  },
  blast_radius: {
    type: "score",
    instructions: "If this change is wrong, how much of the product does it break?",
    criteria: [
      "Tiny: one guarded edge case in one function, or one value of one entry.",
      "Contained: one screen, one route, one network or one vehicle.",
      "Wide: a shared path such as app launch, every request, every network's prices or the trip planner's core.",
      "Critical: money, privacy (what is logged or sent), car commands, security or users' data.",
    ],
  },
  hidden_one_way: {
    type: "noul",
    instructions:
      "Could this change leave behind something the old code can't handle or a revert can't take back: a new or changed stored or saved format, deleted data, personal data sent somewhere new or in more detail, a new permanent identifier, or something logged that shouldn't be? Doing more of what the code already did, in the same format, doesn't count.",
  },
  blocking: {
    type: "noul",
    instructions: "Does the review report a problem that should stop this change merging as it is?",
  },
  route: {
    type: "choice",
    instructions:
      "The owner lets a pull request merge without them when all of these hold: a two-way door, a tiny or contained blast radius, no blocker or major finding, the evidence supports the change, and every check passed. Should this one merge without a person looking at it first?",
    criteria: {
      auto_merge: "Yes: all of the owner's conditions hold.",
      human_review: "No: a person should look before it merges.",
      none_of_these: "Neither describes this pull request.",
    },
  },
};

/** The probabilities the decision uses, from Jev's answers. Anything missing reads as the cautious value. */
export function readJev(answers) {
  const p = (name, key) => answers?.[name]?.probabilities?.[key];
  const blast = answers?.blast_radius?.probabilities ?? {};
  const small = Number(blast["0"] ?? 0) + Number(blast["1"] ?? 0);
  return {
    twoWay: Number(p("door", "two_way") ?? 0),
    smallBlast: Object.keys(blast).length > 0 ? small : 0,
    blastScore: Number(answers?.blast_radius?.score ?? 3),
    hiddenOneWay: Number(answers?.hidden_one_way?.noul ?? 1),
    blocking: Number(answers?.blocking?.noul ?? 1),
    autoMerge: Number(p("route", "auto_merge") ?? 0),
  };
}

export function jevFailures(jev, thresholds) {
  const failures = [];
  const pct = (value) => `${Math.round(value * 100)}%`;
  if (jev.twoWay < thresholds.twoWay) failures.push(`Jev: two-way door ${pct(jev.twoWay)} (needs ${pct(thresholds.twoWay)})`);
  if (jev.smallBlast < thresholds.smallBlast) failures.push(`Jev: tiny or contained blast radius ${pct(jev.smallBlast)} (needs ${pct(thresholds.smallBlast)})`);
  if (jev.hiddenOneWay > thresholds.hiddenOneWayMax) failures.push(`Jev: something could outlive a revert ${pct(jev.hiddenOneWay)} (allowed ${pct(thresholds.hiddenOneWayMax)})`);
  if (jev.blocking > thresholds.blockingMax) failures.push(`Jev: the review reports a blocking problem ${pct(jev.blocking)} (allowed ${pct(thresholds.blockingMax)})`);
  if (jev.autoMerge < thresholds.autoMerge) failures.push(`Jev: merge without a person ${pct(jev.autoMerge)} (needs ${pct(thresholds.autoMerge)})`);
  return failures;
}

// ---- The decision -----------------------------------------------------------------------------------------------

/** The Merge Danger table: only a two-way door with a tiny or contained blast radius can merge unattended. */
export function mergeDangerFailures(combined) {
  const failures = [];
  if (combined.door === "one_way") failures.push("Merge Danger: a one-way door");
  if (combined.door === "unknown") failures.push("Merge Danger: the door wasn't called by both the writer and the reviewer");
  if (combined.blast === "wide" || combined.blast === "critical") failures.push(`Merge Danger: a ${combined.blast} blast radius`);
  if (combined.blast === "unknown") failures.push("Merge Danger: the blast radius wasn't called by both the writer and the reviewer");
  return failures;
}

export function decide(groups) {
  const reasons = Object.values(groups).flat();
  return { merge: reasons.length === 0, reasons };
}

// ---- The comment ------------------------------------------------------------------------------------------------

const label = (value) => (value ? words(value) : "—");

export function renderComment({ mode, decision, writer, verdict, wires, combined, jev, checks, runUrl, model, jevModel }) {
  const headline =
    mode === "on"
      ? decision.merge
        ? "✅ **Auto-merged**: every layer agreed it's safe to merge without a person."
        : "🧑 **Needs you**: it stays open for your review."
      : decision.merge
        ? `🔍 **${mode === "practice" ? "Practice" : "Shadow mode"}: would auto-merge.** Nothing was merged.`
        : `🔍 **${mode === "practice" ? "Practice" : "Shadow mode"}: would send this to you.** Nothing was merged.`;
  const lines = [MARKER, "### Merge gate", "", headline, ""];
  if (!decision.merge) {
    lines.push("**Why:**", ...decision.reasons.map((reason) => `- ${reason}`), "");
  }
  lines.push(
    "| Merge Danger | Door | Blast radius |",
    "|---|---|---|",
    `| Writer (PR body) | ${label(writer?.door)} | ${label(writer?.blast)} |`,
    `| Reviewer (${model}) | ${label(verdict?.door)} | ${label(verdict?.blast)} |`,
    ...(wires ?? []).map((wire) => `| Tripwire: ${wire.reason} | ${label(wire.door)} | ${label(wire.blast)} |`),
    `| **Most cautious** | **${label(combined?.door)}** | **${label(combined?.blast)}** |`,
    "",
  );
  if (jev) {
    const pct = (value) => `${Math.round(value * 100)}%`;
    lines.push(
      `Jev (\`${jevModel}\`): two-way ${pct(jev.twoWay)} · tiny or contained ${pct(jev.smallBlast)} · outlives a revert ${pct(jev.hiddenOneWay)} · blocking ${pct(jev.blocking)} · merge without a person ${pct(jev.autoMerge)}`,
      "",
    );
  }
  if (checks) lines.push(`Checks: ${checks}`, "");
  const modeWords = mode === "practice" ? "the `gate-practice` label: practice, never merges" : `repo variable \`AUTO_MERGE\` is \`${mode}\``;
  lines.push(`<sub>[Gate run](${runUrl}) · ${modeWords} · add the \`needs-human\` label to keep any pull request for yourself</sub>`);
  return lines.join("\n");
}
