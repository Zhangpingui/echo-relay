#!/usr/bin/env node
// Executed at the legacy bin/wecom-ax path. This client has no AX code,
// shell invocation, write protocol or fallback to the old executable.
"use strict";
const fs = require("node:fs");
const { connect } = require("node:net");
const { join, dirname } = require("node:path");
const { homedir } = require("node:os");
const { createHash } = require("node:crypto");
const fail = (error_code, error) => ({ ok: false, sent: false, error_code, error });
const unavailable = fail("AX_SERVICE_OFFLINE", "EchoRelay 本机桥未就绪。离线历史仍可查询。");
const unsupported = fail("AX_UNSUPPORTED", "统一桥仅读取可核验的可见会话，无法执行该操作。");
const noSend = fail("AX_WORKBENCH_REQUIRED", "请在 EchoRelay 工作台核对当前来信和收件人。旧草稿没有发出。");
function convert([command, ...args]) {
  const options = new Map();
  const allowed = {
    status: [],
    "window-state": [],
    chats: ["--limit", "--pages", "--unread-only"],
    read: ["--target", "--limit", "--scroll-up", "--scan-pages", "--restore-selection", "--exact"],
    send: [
      "--target",
      "--expected-subtitle",
      "--expected-is-group",
      "--text-base64",
      "--restore-app",
      "--dry-run",
    ],
  };
  if (!Object.hasOwn(allowed, command)) return unsupported;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!allowed[command].includes(key) || options.has(key)) return unsupported;
    if (["--unread-only", "--restore-selection", "--exact", "--restore-app", "--dry-run"].includes(key)) {
      options.set(key, true);
    } else {
      const value = args[++i];
      if (typeof value !== "string" || value.startsWith("--")) return unsupported;
      options.set(key, key === "--text-base64" ? true : value);
    }
  }
  if (command === "status" || command === "window-state") return { op: command };
  const target = options.get("--target");
  if (command === "send") {
    if (!options.has("--dry-run")) return noSend;
    const group = options.get("--expected-is-group");
    if (group !== undefined && group !== "true" && group !== "false") return unsupported;
    return {
      op: "check",
      target,
      subtitle: options.get("--expected-subtitle"),
      isGroup: group === undefined ? undefined : group === "true",
    };
  }
  const limit = Number(options.get("--limit") ?? (command === "read" ? 25 : 50));
  if (!Number.isSafeInteger(limit) || limit <= 0 || Number(options.get("--scroll-up") ?? 0) !== 0)
    return unsupported;
  if (command === "chats")
    return { op: "chats", limit: Math.min(200, limit), unreadOnly: options.has("--unread-only") };
  return { op: "read", target, limit: Math.min(200, limit) };
}
function check(path, kind) {
  const s = fs.lstatSync(path);
  if (
    s.uid !== process.getuid() ||
    s.mode & 0o077 ||
    !s[kind]() ||
    (kind === "isFile" && (s.nlink !== 1 || s.size > 8192))
  )
    throw Error();
}
async function main() {
  let args = process.argv.slice(2),
    deadline = Date.now() + 14000,
    parent;
  if (args.length === 1 && args[0] === "--stdin") {
    const raw = fs.readFileSync(0, "utf8");
    if (Buffer.byteLength(raw) > 8192) return unsupported;
    const job = JSON.parse(raw);
    if (!Array.isArray(job.args) || !job.args.every((x) => typeof x === "string")) return unsupported;
    args = job.args;
    if (
      !Number.isSafeInteger(job.deadline) ||
      job.deadline > Date.now() + 20000 ||
      job.parent !== process.ppid ||
      job.parent <= 1
    )
      return unavailable;
    deadline = job.deadline;
    parent = job.parent;
  }
  const request = convert(args);
  if (!request.op) return request;
  const dir = join(homedir(), ".echorelay-wecom");
  const path = join(dir, "read.sock");
  const manifest = join(dir, "pair.json");
  check(dir, "isDirectory");
  check(manifest, "isFile");
  check(path, "isSocket");
  const pair = JSON.parse(fs.readFileSync(manifest, "utf8"));
  if (
    pair.v !== 1 ||
    pair.root !== fs.realpathSync(dirname(__dirname)) ||
    !/^[0-9a-f]{64}$/.test(pair.token) ||
    createHash("sha256").update(fs.readFileSync(__filename)).digest("hex") !== pair.bin.after
  )
    return unavailable;
  const timeout = deadline - Date.now();
  if (timeout <= 0 || (parent && parent !== process.ppid)) return unavailable;
  const frame = JSON.stringify({ v: 1, token: pair.token, deadline, request }) + "\n";
  if (Buffer.byteLength(frame) > 8192) return unsupported;
  const s = connect(path);
  const timer = setTimeout(() => s.destroy(), timeout);
  // execFileSync closes stdin after the job. Its parent may disappear
  // while this read is queued behind a long observation or a send.
  const watch =
    parent &&
    setInterval(() => {
      if (process.ppid !== parent) s.destroy();
    }, 20);
  const chunks = [];
  let length = 0;
  try {
    s.write(frame);
    for await (const chunk of s) {
      length += chunk.length;
      if (length > 4 * 1024 * 1024 + 1) return unavailable;
      chunks.push(chunk);
    }
    const response = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (request.op === "read" && response.ok === true) {
      for (const msg of response.messages)
        if (msg.direction === "out") msg.sender = process.env.WECOM_SELF_LABEL || "我";
    }
    return response;
  } finally {
    clearTimeout(timer);
    if (watch) clearInterval(watch);
    s.destroy();
  }
}
const print = (result) => process.stdout.write(JSON.stringify(result) + "\n");
main().then(print, () => print(unavailable));
