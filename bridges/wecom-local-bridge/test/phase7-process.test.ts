import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { NativeAxWeComTransport } from "../src/index.js";

// Exercise execFile, the live stdin pipe and process cancellation without
// launching the real macOS helper or inspecting an actual IM window.
const fixture = String.raw`#!/usr/bin/env node
const fs=require("node:fs");
const path=require("node:path");
const marker=path.join(__dirname,"attempts");
const operation=process.argv[2];
const output=value=>process.stdout.write(JSON.stringify(value));
if(operation==="chats"){
  output({ok:true,context_id:"fixture",chats:[{name:"合成",subtitle:"一组",preview:"你好",unread_count:1}]});
} else if (operation==="read-verified") {
  output({ok:true,verified:true,context_id:"fixture",at_bottom:true,chat_name:"合成",subtitle:"一组",active_header:"合成",
    messages:[{direction:"inbound",msg_type:"text",text:"你好"}],tail_token:"only-in-the-helper"});
} else if(operation==="send-verified"){
  require("node:readline").createInterface({input:process.stdin}).once("line",line=>{
    const value=JSON.parse(line);
    if (Object.keys(value).join()!=="text" || value.text!=="助手代回\n第二行" || process.argv.join(" ").includes("助手代回")) process.exit(21);
    fs.appendFileSync(marker,"1");
    const mode=fs.readFileSync(path.join(__dirname,"mode"),"utf8");
    setTimeout(()=>{
      if (process.stdin.readableEnded) process.exit(22);
      output({ok:true,delivery_state:"local_visible",external_sent_id:"synthetic"});
      process.exitCode=mode==="bad-exit"?2:0;
      process.stdin.destroy();
    },mode==="disconnect"?3000:35);
  });
} else process.exit(20);
`;

for (const mode of ["ok", "bad-exit", "disconnect"]) {
  it(
    "TC-713/711 synthetic subprocess keeps private text off argv, no retry on " + mode,
    {
      skip: process.platform === "win32",
    },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "bridge-child-"));
      const cleanup = new AsyncDisposableStack();
      t.after(() => cleanup.disposeAsync());
      cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
      const axBinPath = join(dir, "synthetic.cjs");
      const attempts = join(dir, "attempts");
      // File creation alone is not evidence that the child processed stdin.
      writeFileSync(attempts, "");
      writeFileSync(axBinPath, fixture, { mode: 0o700 });
      writeFileSync(join(dir, "mode"), mode);
      const tr = new NativeAxWeComTransport({
        axBinPath,
        stateDbPath: join(dir, "synthetic.db"),
        emitUnreadOnFirstPoll: true,
        dryRun: false,
      });
      cleanup.defer(() => tr.close());
      const [frame] = await tr.pollNewMessages();
      assert(frame);
      tr.confirmInbound(frame.event_id);
      const target = {
        displayName: "合成",
        disambiguationHint: "一组",
        externalId: frame.contact.external_id,
      };
      const send = (id: string) =>
        tr.sendText(target, "助手代回\n第二行", "human_approved", {
          triggerExternalMsgId: frame.external_msg_id,
          idempotencyKey: id,
          deadlineMs: Date.now() + 7000,
          isCurrent: () => mode !== "disconnect" || statSync(attempts).size === 0,
        });
      const receipt = await send("first");
      assert.equal(readFileSync(attempts, "utf8"), "1");
      assert.equal(receipt.deliveryState, mode === "ok" ? "local_visible" : "unknown");
      assert.equal((await send("second")).ok, false);
      assert.equal(readFileSync(attempts, "utf8"), "1");
    },
  );
}
