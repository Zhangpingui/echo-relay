#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const docker = process.argv.includes("--docker");
const settings = ["ECHORELAY_BRIDGE_TOKEN", "ECHORELAY_ONEBOT_TOKEN"];
if (docker) settings.push("ECHORELAY_ADMIN_TOKEN");

let template = readFileSync(resolve(root, ".env.example"), "utf8");
for (const key of settings) {
  template = template.replace(new RegExp("^" + key + "=$", "m"), key + "=" + randomBytes(32).toString("hex"));
}
try {
  writeFileSync(resolve(root, ".env"), template, { flag: "wx", mode: 0o600 });
  console.log("已创建 .env。各通道使用独立令牌，请勿提交或分享此文件。");
  if (docker) console.log("启动后请从 .env 复制 ECHORELAY_ADMIN_TOKEN，在本机浏览器解锁工作台。");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log("已有 .env，保留原文件。新增配置可参考 .env.example。");
  if (docker) console.log("Compose 需要非空 ECHORELAY_ADMIN_TOKEN。");
}
