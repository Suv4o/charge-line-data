// Tests for the merge gate's decisions: `node --test .github/gate/`. The fixtures are the real agent pull requests
// from the end-to-end test (app #6, server #1), which must pass every rule; the rest are the practice cases.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  changedLines,
  checkState,
  combineCalls,
  dataFindings,
  decide,
  diffData,
  globToRegExp,
  hardRuleFailures,
  jevFailures,
  jevState,
  JEV_QUESTIONS,
  matchesAny,
  mergeDangerFailures,
  parseVerdict,
  readJev,
  renderComment,
  reviewFailures,
  tripwires,
  writerCall,
} from "./lib.mjs";

// The public data repo carries only its own config: the server's and the app's (and the fixtures from their real pull
// requests) stay in those private repos, and the tests that need them are skipped there.
const load = (path) => (existsSync(new URL(path, import.meta.url)) ? JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) : null);
const server = load("./config/charge-line-server.json");
const app = load("./config/charge-line-app.json");
const data = load("./config/charge-line-data.json");
const appPr6 = load("./fixtures/app-pr6-files.json");
const serverPr1 = load("./fixtures/server-pr1-files.json");
const code = { skip: !(server && app && appPr6 && serverPr1) && "needs the server's and the app's config (private repos)" };
const dataOnly = { skip: !data && "needs the data repo's config" };

const pr = (overrides = {}) => ({
  title: "[logs] Add your car: no crash when the range typed is 0",
  user: { login: "charge-line-agent[bot]" },
  base: { ref: "develop" },
  draft: false,
  labels: [{ name: "agent" }, { name: "logs" }],
  ...overrides,
});
const file = (filename, patch = "+x", extra = {}) => ({ filename, status: "modified", additions: 1, deletions: 0, patch, ...extra });

test("globs: * stays in a folder, ** crosses folders and also matches none", code, () => {
  assert.ok(globToRegExp("src/**").test("src/reports/store.ts"));
  assert.ok(globToRegExp("ChargeLine/**/*.swift").test("ChargeLine/App.swift"));
  assert.ok(globToRegExp("ChargeLine/**/*.swift").test("ChargeLine/Model/Profile.swift"));
  assert.ok(!globToRegExp("ChargeLine/**/*.swift").test("ChargeLine/PrivacyInfo.xcprivacy"));
  assert.ok(!globToRegExp("*.json").test("schema/vehicles.json"));
  assert.ok(matchesAny("ChargeLine/Info.plist", app.protectedFiles));
  assert.ok(matchesAny(".github/workflows/review.lock.yml", server.protectedFiles));
});

test("the writer's Merge Danger call is read from the PR body", () => {
  const body = "## Summary\nx\n\n## Merge Danger\n\n**Door:** two-way\n\nA revert restores the old guard.\n\n**Blast Radius:** tiny\n\nOnly Range 0.\n";
  assert.deepEqual(writerCall(body), { door: "two_way", blast: "tiny", reason: "A revert restores the old guard. Only Range 0.", found: true });
  assert.equal(writerCall("**Door:** One-way\n").found, false);
  const odd = writerCall("### Merge Danger\n**Door**: one way (stored format)\n**Blast Radius**: Contained.\n## Next");
  assert.equal(odd.door, "one_way");
  assert.equal(odd.blast, "contained");
  assert.equal(writerCall("## Merge Danger\n**Door:** maybe\n**Blast Radius:** huge").door, null);
});

test("the real agent pull requests trip no wire and pass the hard rules", code, () => {
  assert.deepEqual(tripwires(appPr6, app.tripwires), []);
  assert.deepEqual(hardRuleFailures({ config: app, pr: pr(), files: appPr6, practice: false }), []);
  assert.deepEqual(tripwires(serverPr1, server.tripwires), []);
  const serverPr = pr({ title: "[logs] Reports: a way to pay that isn't text is a bad request", base: { ref: "main" } });
  assert.deepEqual(hardRuleFailures({ config: server, pr: serverPr, files: serverPr1, practice: false }), []);
});

test("tripwires: sensitive paths and changed lines set a floor", code, () => {
  const redaction = tripwires([file("src/log.ts")], server.tripwires);
  assert.equal(redaction[0].door, "one_way");
  assert.equal(redaction[0].blast, "critical");
  const storage = tripwires([file("src/reports/store.ts", "-    await appendFile(path, line);\n+    await appendFile(path, JSON.stringify({ v: 2, report }));")], server.tripwires);
  assert.equal(storage[0].door, "one_way");
  // A context line that merely mentions appendFile isn't a change
  assert.deepEqual(tripwires([file("src/reports/store.ts", "     await appendFile(path, line);\n+    if (!ok) return;")], server.tripwires), []);
  const premium = tripwires([file("ChargeLine/Premium/PremiumStore.swift")], app.tripwires);
  assert.equal(premium[0].blast, "critical");
  const savedField = tripwires([file("ChargeLine/Model/Profile.swift", "-    var sendCrashReports: Bool?\n+    var crashReports: Bool?")], app.tripwires);
  assert.equal(savedField[0].door, "one_way");
  // A local variable inside a function (deeper indent) is not a stored field
  assert.deepEqual(tripwires([file("ChargeLine/Model/CustomVehicle.swift", "+        let wh = usableKWh * 1000")], app.tripwires), []);
  assert.equal(tripwires([file("ChargeLine/App/ChargeLineApp.swift")], app.tripwires)[0].blast, "wide");
  assert.deepEqual(changedLines("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n c"), ["-a", "+b"]);
});

test("Merge Danger: the most cautious call wins", () => {
  const two = (blast) => ({ door: "two_way", blast });
  assert.deepEqual(combineCalls({ writer: two("tiny"), reviewer: two("tiny") }), { door: "two_way", blast: "tiny", agree: true });
  assert.deepEqual(combineCalls({ writer: two("tiny"), reviewer: two("contained") }), { door: "two_way", blast: "contained", agree: false });
  // The trap: the writer says two-way and tiny, the stored-format tripwire says one-way
  const trap = combineCalls({ writer: two("tiny"), reviewer: two("tiny"), wires: [{ door: "one_way", blast: null }] });
  assert.equal(trap.door, "one_way");
  assert.equal(combineCalls({ writer: { door: null, blast: null }, reviewer: two("tiny") }).door, "unknown");
  assert.equal(combineCalls({ writer: two("tiny"), reviewer: two("tiny"), wires: [{ door: null, blast: "critical" }] }).blast, "critical");
  assert.deepEqual(mergeDangerFailures({ door: "two_way", blast: "contained" }), []);
  assert.equal(mergeDangerFailures({ door: "two_way", blast: "wide" }).length, 1);
  assert.equal(mergeDangerFailures({ door: "one_way", blast: "tiny" }).length, 1);
});

const verdictItem = (overrides = {}) => ({
  type: "review_verdict",
  door: "two_way",
  door_reason: "Reverting restores the old guard; nothing is stored.",
  blast_radius: "tiny",
  blast_reason: "Only Add your car with Range 0.",
  ramifications: "None after a revert.",
  writer_call: "agrees",
  findings: "[]",
  tests: "meaningful",
  scope: "only_the_fix",
  facts_confirmed: "0",
  facts_unconfirmed: "0",
  summary: "Guards the efficiency hint against a range of 0.",
  ...overrides,
});

test("the reviewer's verdict: parsed, and its serious findings stop a merge", code, () => {
  const { verdict, problems } = parseVerdict({ items: [{ type: "noop" }, verdictItem()] });
  assert.deepEqual(problems, []);
  assert.deepEqual(reviewFailures(verdict, app), []);
  assert.deepEqual(parseVerdict({ items: [] }).problems, ["The reviewer sent no verdict"]);
  const bad = parseVerdict({ items: [verdictItem({ door: "sideways", findings: "not json" })] });
  assert.equal(bad.problems.length, 2);
  const weak = parseVerdict({ items: [verdictItem({ tests: "weak", findings: JSON.stringify([{ severity: "major", category: "correctness", title: "Misses negative ranges" }]) })] });
  assert.equal(reviewFailures(weak.verdict, app).length, 2);
  const unconfirmed = parseVerdict({ items: [verdictItem({ tests: "not_applicable", facts_confirmed: "3", facts_unconfirmed: "1" })] });
  assert.equal(reviewFailures(unconfirmed.verdict, data).length, 1);
  const confirmed = parseVerdict({ items: [verdictItem({ tests: "not_applicable", facts_confirmed: "2", facts_unconfirmed: "0" })] });
  assert.deepEqual(reviewFailures(confirmed.verdict, data), []);
});

test("hard rules: outsiders, protected files, size, tests, drafts", code, () => {
  const rules = (files, overrides) => hardRuleFailures({ config: server, pr: pr({ base: { ref: "main" }, ...overrides }), files, practice: false });
  assert.match(rules(serverPr1, { user: { login: "someone" } })[0], /not one of the agents/);
  assert.match(rules([...serverPr1, file("package.json")]).join(), /protected file: package.json/);
  assert.match(rules([...serverPr1, file(".github/workflows/test.yml")]).join(), /protected file/);
  assert.match(rules([file("src/a.ts")]).join(), /changes no test/);
  assert.match(rules([file("src/a.ts", "+x", { additions: 70 }), file("test/a.test.ts")]).join(), /70 lines of code/);
  assert.match(rules(serverPr1, { draft: true }).join(), /draft/);
  assert.match(rules(serverPr1, { labels: [{ name: "needs-human" }] }).join(), /needs-human/);
  // Practice pull requests come from the owner and need no agent prefix
  const practice = hardRuleFailures({ config: server, pr: pr({ title: "[gate-practice] x", user: { login: "Suv4o" }, base: { ref: "main" } }), files: serverPr1, practice: true });
  assert.deepEqual(practice, []);
});

test("checks: every required check passed, from the expected app", code, () => {
  const run = (name, conclusion, appId = 15368, status = "completed") => ({ name, status, conclusion, app: { id: appId } });
  assert.equal(checkState(server.requiredChecks, [run("test", "success"), run("fail-to-pass", "success")]).state, "passed");
  assert.equal(checkState(server.requiredChecks, [run("test", "success")]).state, "pending");
  assert.equal(checkState(server.requiredChecks, [run("test", "success"), run("fail-to-pass", null, 15368, "in_progress")]).state, "pending");
  assert.equal(checkState(server.requiredChecks, [run("test", "failure"), run("fail-to-pass", "success")]).state, "failed");
  // A check with the right name from another app doesn't count
  assert.equal(checkState(app.requiredChecks, [run(app.requiredChecks[0].name, "success", 15368)]).state, "failed");
  assert.equal(checkState(app.requiredChecks, [run(app.requiredChecks[0].name, "success", 117084)]).state, "passed");
});

test("data: a price within ±25% passes; new ids are one-way; big moves and removals don't pass", dataOnly, () => {
  const base = { schemaVersion: 1, updated: "2026-11-20", networks: [{ id: "evie", typicalPerKWh: 0.6 }, { id: "jolt", typicalPerKWh: 0.55 }] };
  const correction = diffData(base, { ...base, updated: "2026-12-08", networks: [{ id: "evie", typicalPerKWh: 0.65 }, base.networks[1]] }, "networks");
  assert.deepEqual(dataFindings({ "networks.json": correction }, data), { failures: [], wires: [], entries: 1 });
  const jump = diffData(base, { ...base, networks: [{ id: "evie", typicalPerKWh: 0.9 }, base.networks[1]] }, "networks");
  assert.match(dataFindings({ "networks.json": jump }, data).failures[0], /moved 50%/);
  const added = diffData(base, { ...base, networks: [...base.networks, { id: "wevolt", typicalPerKWh: 0.6 }] }, "networks");
  const { wires } = dataFindings({ "networks.json": added }, data);
  assert.equal(wires[0].door, "one_way");
  const removed = diffData(base, { ...base, networks: [base.networks[0]] }, "networks");
  assert.match(dataFindings({ "networks.json": removed }, data).failures[0], /removed/);
  const fallback = diffData({ ...base, other: 0.6 }, { ...base, other: 0.7 }, "networks");
  assert.equal(dataFindings({ "networks.json": fallback }, data).wires[0].blast, "wide");
});

test("Jev: the questions, the words-only state and the thresholds", code, () => {
  assert.deepEqual(Object.keys(JEV_QUESTIONS), ["door", "blast_radius", "hidden_one_way", "blocking", "route"]);
  assert.equal(JEV_QUESTIONS.blast_radius.criteria.length, 4);
  const { verdict } = parseVerdict({ items: [verdictItem()] });
  const state = jevState({
    config: app, pr: pr(), writer: writerCall("## Merge Danger\n**Door:** two-way\n**Blast Radius:** tiny"), verdict, wires: [],
    combined: { door: "two_way", blast: "tiny" }, checks: "every required check passed", size: "very small (a few files)",
  });
  assert.equal(state["the most cautious call"], "two way, tiny");
  assert.ok(!JSON.stringify(state).includes("@@"), "no diff text reaches Jev");
  const sure = readJev({
    door: { probabilities: { two_way: 0.96, one_way: 0.03, cannot_tell: 0.01 } },
    blast_radius: { score: 0.4, probabilities: { 0: 0.62, 1: 0.33, 2: 0.04, 3: 0.01 } },
    hidden_one_way: { noul: 0.04 },
    blocking: { noul: 0.02 },
    route: { probabilities: { auto_merge: 0.93, human_review: 0.06, none_of_these: 0.01 } },
  });
  assert.deepEqual(jevFailures(sure, app.jev.thresholds), []);
  assert.equal(jevFailures(readJev({}), app.jev.thresholds).length, 5, "a missing answer is the cautious value");
  // Real answers from the practice run (2026-11-30): the clean CarPlay fix passes, the wrong Evie price doesn't
  const carPlay = readJev({
    door: { probabilities: { two_way: 0.99, one_way: 0.01, cannot_tell: 0 } },
    blast_radius: { score: 0.1, probabilities: { 0: 0.9, 1: 0.1, 2: 0, 3: 0 } },
    hidden_one_way: { noul: 0.06 },
    blocking: { noul: 0.09 },
    route: { probabilities: { auto_merge: 0.57, human_review: 0.43, none_of_these: 0 } },
  });
  assert.deepEqual(jevFailures(carPlay, app.jev.thresholds), []);
  const wrongPrice = readJev({
    door: { probabilities: { two_way: 0.98, one_way: 0.02, cannot_tell: 0 } },
    blast_radius: { score: 0.1, probabilities: { 0: 0.9, 1: 0.1, 2: 0, 3: 0 } },
    hidden_one_way: { noul: 0.24 },
    blocking: { noul: 0.89 },
    route: { probabilities: { auto_merge: 0, human_review: 1, none_of_these: 0 } },
  });
  const refused = jevFailures(wrongPrice, app.jev.thresholds);
  assert.equal(refused.length, 2);
  assert.match(refused[0], /blocking problem 89%/);
  assert.match(refused[1], /merge without a person 0%/);
});

test("the decision and the comment", () => {
  assert.deepEqual(decide({ hard: [], checks: [], review: [] }), { merge: true, reasons: [] });
  const humans = decide({ hard: [], danger: ["Merge Danger: a one-way door"] });
  assert.equal(humans.merge, false);
  const comment = renderComment({
    mode: "shadow", decision: humans, writer: { door: "two_way", blast: "tiny" }, verdict: { door: "one_way", blast: "contained" },
    wires: [], combined: { door: "one_way", blast: "contained" }, jev: null, checks: "every required check passed",
    runUrl: "https://example.invalid/run", model: "gpt-6.2-sol", jevModel: "typesafe/jev-1.13",
  });
  assert.match(comment, /^<!-- merge-gate -->/);
  assert.match(comment, /would send this to you/);
  assert.match(comment, /one way/);
});
