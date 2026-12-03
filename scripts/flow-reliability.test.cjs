// Compile local TypeScript modules for behavioral tests without a Next server.
const ts = require("typescript");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const ROOT = path.join(__dirname, "..");
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith("@/")) request = path.join(ROOT, request.slice(2));
  return originalResolve.call(this, request, ...rest);
};
require.extensions[".ts"] = (module, filename) => {
  module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, filename);
};

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { flowProjectUrl, canonicalFlowProject, resolveFlowProject, generateInProject } = require("../lib/flowAdapter.ts");

test("flowProjectUrl: optional; unset means no env project", () => {
  const saved = process.env.FLOW_PROJECT_URL;
  delete process.env.FLOW_PROJECT_URL;
  try {
    assert.equal(flowProjectUrl(), null);
  } finally {
    if (saved !== undefined) process.env.FLOW_PROJECT_URL = saved;
  }
});

test("flowProjectUrl: set but not a Flow project URL fails with an actionable message", () => {
  const saved = process.env.FLOW_PROJECT_URL;
  process.env.FLOW_PROJECT_URL = "https://flow.google.com/?pli=1";
  try {
    assert.throws(() => flowProjectUrl(), /FLOW_PROJECT_URL/);
  } finally {
    if (saved === undefined) delete process.env.FLOW_PROJECT_URL; else process.env.FLOW_PROJECT_URL = saved;
  }
});

test("flowProjectUrl: returns a valid project URL", () => {
  const saved = process.env.FLOW_PROJECT_URL;
  process.env.FLOW_PROJECT_URL = " https://flow.google.com/project/70448001-5571-434c-9afe-e78ec83cd5c3 ";
  try {
    assert.equal(flowProjectUrl(), "https://flow.google.com/project/70448001-5571-434c-9afe-e78ec83cd5c3");
  } finally {
    if (saved === undefined) delete process.env.FLOW_PROJECT_URL; else process.env.FLOW_PROJECT_URL = saved;
  }
});

const { flowDeadlineMs, isFatalFlowError, flowErrorMessage } = require("../lib/flowPollPolicy.ts");

test("poll deadline is wall clock: 5 min image, 20 min video", () => {
  assert.equal(flowDeadlineMs(false), 5 * 60_000);
  assert.equal(flowDeadlineMs(true), 20 * 60_000);
});

test("fatal Flow errors stop polling, transient ones do not", () => {
  for (const code of ["generated_asset_not_found", "job_asset_identity_missing", "ui_changed", "login_required", "download_failed", "download_type_mismatch", "generation_failed"]) {
    const error = Object.assign(new Error("x"), { code });
    assert.equal(isFatalFlowError(error), true, code);
  }
  assert.equal(isFatalFlowError(Object.assign(new Error("x"), { code: "browser_error" })), false);
  assert.equal(isFatalFlowError(new Error("socket hang up")), false);
  assert.equal(isFatalFlowError(null), false);
});

test("error message carries the diagnostic screenshot path when present", () => {
  assert.equal(flowErrorMessage("boom", "C:/diag/job-1.png"), "boom (screenshot: C:/diag/job-1.png)");
  assert.equal(flowErrorMessage("boom"), "boom");
});

test("getFlowEngine is one per process even when the module is bundled twice", async () => {
  // Next gives every route its own copy of lib/flowAdapter.ts; simulate that.
  const file = require.resolve("../lib/flowAdapter.ts");
  const first = require(file);
  delete require.cache[file];
  const second = require(file);
  assert.notEqual(first.getFlowEngine, second.getFlowEngine);
  const a = first.getFlowEngine();
  const b = second.getFlowEngine();
  assert.equal(a, b);
  await Promise.allSettled([a, b]);
});

test("frame prompt tells Flow which attached image is first and last", () => {
  const { framePrompt } = require("../lib/flowAdapter.ts");
  assert.equal(framePrompt("waves", false, false), "waves");
  assert.equal(framePrompt("waves", true, false), "Use the first attached image as the first frame. waves");
  assert.equal(
    framePrompt("waves", true, true),
    "Use the first attached image as the first frame and the second attached image as the last frame. waves",
  );
});

test("an unreadable start frame fails the submit instead of being dropped", async () => {
  const { submitFlowVideo } = require("../lib/flowAdapter.ts");
  await assert.rejects(
    submitFlowVideo({ prompt: "waves", startFrame: "blob:http://localhost:3000/5d1c" }),
    /Start frame could not be read/,
  );
});

// ── One Flow project per workspace ───────────────────────────────────────────
const P = (n) => `https://flow.google.com/project/${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
function memoryStore() {
  const m = new Map();
  return { m, get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), delete: (k) => m.delete(k) };
}
function counter() {
  let n = 0;
  const create = async () => { const k = ++n; await new Promise((r) => setTimeout(r, 20)); return P(k) + "/edit/xyz?x=1"; };
  return { create, count: () => n };
}
async function withoutEnv(fn) {
  const saved = process.env.FLOW_PROJECT_URL;
  delete process.env.FLOW_PROJECT_URL;
  try { return await fn(); } finally { if (saved !== undefined) process.env.FLOW_PROJECT_URL = saved; }
}

test("canonicalFlowProject keeps only the project part of a Flow URL", () => {
  assert.equal(canonicalFlowProject(P(1).toUpperCase().replace("HTTPS://FLOW.GOOGLE.COM", "https://flow.google.com") + "/edit/a?b=1"), P(1));
  assert.equal(canonicalFlowProject("https://flow.google.com/404?reason=project"), null);
  assert.equal(canonicalFlowProject("https://evil.example/project/" + P(1).slice(-36)), null);
  assert.equal(canonicalFlowProject(undefined), null);
});

test("a workspace gets one project on its first job and keeps it", () => withoutEnv(async () => {
  const store = memoryStore(); const c = counter();
  const first = await resolveFlowProject("spaceA", "acc", store, c.create);
  const again = await resolveFlowProject("spaceA", "acc", store, c.create);
  assert.equal(first.url, P(1));
  assert.equal(again.url, P(1));
  assert.equal(c.count(), 1);
  assert.equal(store.get("acc:spaceA"), P(1), "stored canonical, without /edit or query");
}));

test("parallel first jobs of one workspace share one new project; other workspaces get their own", () => withoutEnv(async () => {
  const store = memoryStore(); const c = counter();
  const [a1, a2, b] = await Promise.all([
    resolveFlowProject("spaceA", "acc", store, c.create),
    resolveFlowProject("spaceA", "acc", store, c.create),
    resolveFlowProject("spaceB", "acc", store, c.create),
  ]);
  assert.equal(a1.url, a2.url);
  assert.notEqual(a1.url, b.url);
  assert.equal(c.count(), 2);
}));

test("no workspace: FLOW_PROJECT_URL when set, else one shared gallery project", async () => {
  const store = memoryStore(); const c = counter();
  const saved = process.env.FLOW_PROJECT_URL;
  process.env.FLOW_PROJECT_URL = P(9);
  try {
    assert.deepEqual(await resolveFlowProject(undefined, "acc", store, c.create), { key: null, url: P(9) });
    // a workspace never falls back to the env project
    assert.equal((await resolveFlowProject("spaceA", "acc", store, c.create)).url, P(1));
  } finally {
    if (saved === undefined) delete process.env.FLOW_PROJECT_URL; else process.env.FLOW_PROJECT_URL = saved;
  }
  await withoutEnv(async () => {
    const g1 = await resolveFlowProject(undefined, "acc", store, c.create);
    const g2 = await resolveFlowProject("not a valid id!", "acc", store, c.create);
    assert.equal(g1.key, "acc:gallery");
    assert.equal(g1.url, g2.url);
  });
});

test("a project Flow no longer has is replaced once; other errors are not retried", () => withoutEnv(async () => {
  const store = memoryStore(); const c = counter();
  store.set("acc:spaceA", P(7));
  const calls = [];
  const gone = Object.assign(new Error("gone"), { code: "project_unavailable" });
  const engine = {
    createProject: () => c.create(),
    generate: async (opts) => { calls.push(opts.flowProjectUrl); if (opts.flowProjectUrl === P(7)) throw gone; return { id: "job" }; },
  };
  const job = await generateInProject(engine, "spaceA", { accountId: "acc" }, store);
  assert.equal(job.id, "job");
  assert.deepEqual(calls, [P(7), P(1)]);
  assert.equal(store.get("acc:spaceA"), P(1));

  const failing = { createProject: () => c.create(), generate: async () => { throw new Error("quota"); } };
  await assert.rejects(generateInProject(failing, "spaceA", { accountId: "acc" }, store), /quota/);
  assert.equal(store.get("acc:spaceA"), P(1), "an ordinary failure keeps the project");
}));

test("each Flow account keeps its own project for a workspace", () => withoutEnv(async () => {
  const store = memoryStore(); const c = counter();
  const a = await resolveFlowProject("spaceA", "accA", store, c.create);
  const b = await resolveFlowProject("spaceA", "accB", store, c.create);
  const aAgain = await resolveFlowProject("spaceA", "accA", store, c.create);
  assert.notEqual(a.url, b.url);
  assert.equal(aAgain.url, a.url, "switching back finds the first account's project");
  assert.equal(c.count(), 2);
}));
