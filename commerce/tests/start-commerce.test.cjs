const test = require("node:test")
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")

const repoRoot = path.resolve(__dirname, "..", "..")
const startScript = path.join(repoRoot, "docker", "start-commerce.sh")

function resolvePosixShell() {
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Git\\bin\\sh.exe",
        "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
        "sh",
      ]
    : ["/bin/sh", "sh"]

  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue
    const probe = spawnSync(candidate, ["-c", "exit 0"], { encoding: "utf8" })
    if (probe.status === 0) return candidate
  }
  return null
}

function toShellPath(filePath) {
  if (process.platform !== "win32") return filePath
  const normalized = filePath.replace(/\\/g, "/")
  const match = /^([A-Za-z]):\/(.*)$/.exec(normalized)
  return match ? `/${match[1].toLowerCase()}/${match[2]}` : normalized
}

function runStartScript(envOverrides = {}) {
  const shell = resolvePosixShell()
  assert.ok(shell, "POSIX sh is required to test docker/start-commerce.sh")

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hl-start-commerce-"))
  const logFile = path.join(tempDir, "calls.log")
  const stubScript = path.join(tempDir, "stub-hl.cjs")
  const unixScript = path.join(tempDir, "start-commerce.sh")

  // 统一转换为 LF，复现 Dockerfile 中 sed 去除 CR 后的运行环境。
  fs.writeFileSync(unixScript, fs.readFileSync(startScript, "utf8").replace(/\r\n/g, "\n"), "utf8")
  fs.writeFileSync(
    stubScript,
    `const fs = require("node:fs"); fs.appendFileSync(process.env.TEST_CALL_LOG, process.argv.slice(2).join(" ") + "\\n");\n`,
    "utf8",
  )

  try {
    const env = {
      ...process.env,
      HL_START_COMMAND: toShellPath(process.execPath),
      HL_START_SCRIPT: stubScript,
      TEST_CALL_LOG: logFile,
      ...envOverrides,
    }
    if (!("HL_RUN_MIGRATIONS" in envOverrides)) delete env.HL_RUN_MIGRATIONS
    if (!("HL_RUN_SEED" in envOverrides)) delete env.HL_RUN_SEED
    if (!("STOREFRONT_KEY_FILE" in envOverrides)) delete env.STOREFRONT_KEY_FILE

    const result = spawnSync(shell, [toShellPath(unixScript)], {
      encoding: "utf8",
      env,
    })
    const calls = fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean)
      : []
    return { result, calls, tempDir }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

test("start-commerce runs migrations, seed, and start by default for cold start", () => {
  const { result, calls } = runStartScript()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(calls, [
    "--built db:migrate",
    "--built seed",
    "--built start",
  ])
})

test("start-commerce skips migrations and seed when both flags are false and key file exists", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hl-key-"))
  const keyFile = path.join(tempDir, "publishable-key")
  fs.writeFileSync(keyFile, "pk_test_existing_key", "utf8")
  try {
    const { result, calls } = runStartScript({
      HL_RUN_MIGRATIONS: "false",
      HL_RUN_SEED: "false",
      STOREFRONT_KEY_FILE: toShellPath(keyFile),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(calls, ["--built start"])
    assert.match(result.stdout, /Skipping database migrations/)
    assert.match(result.stdout, /Skipping demo seed/)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test("start-commerce fails fast when HL_RUN_SEED=false and STOREFRONT_KEY_FILE is missing", () => {
  const missingKey = path.join(os.tmpdir(), `hl-missing-key-${Date.now()}`)
  const { result, calls } = runStartScript({
    HL_RUN_MIGRATIONS: "false",
    HL_RUN_SEED: "false",
    STOREFRONT_KEY_FILE: toShellPath(missingKey),
  })
  assert.notEqual(result.status, 0)
  assert.deepEqual(calls, [])
  assert.match(result.stderr, /STOREFRONT_KEY_FILE is missing or empty/)
})

test("start-commerce rejects invalid boolean flags before running any command", () => {
  const badMigrate = runStartScript({ HL_RUN_MIGRATIONS: "yes" })
  assert.notEqual(badMigrate.result.status, 0)
  assert.deepEqual(badMigrate.calls, [])
  assert.match(badMigrate.result.stderr, /Invalid boolean value for HL_RUN_MIGRATIONS/)

  const badSeed = runStartScript({ HL_RUN_MIGRATIONS: "false", HL_RUN_SEED: "0" })
  assert.notEqual(badSeed.result.status, 0)
  assert.deepEqual(badSeed.calls, [])
  assert.match(badSeed.result.stderr, /Invalid boolean value for HL_RUN_SEED/)
})
