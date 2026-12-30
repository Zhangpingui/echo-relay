import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { MASKED_API_KEY_PLACEHOLDER as mask } from "@echo-relay/shared";
import { buildServer } from "../src/app.js";
import { callbackFixture, callbackKey, callbackToken } from "./wecom-callback.fixture.js";

const credentials = {
  corpId: "ww123456", agentId: "1000002", corpSecret: "sample-secret",
  token: callbackToken, encodingAesKey: callbackKey,
};
const inbound = "<xml><ToUserName>ww123456</ToUserName><AgentID>1000002</AgentID><FromUserName>fixture</FromUserName><MsgType>text</MsgType><Content><![CDATA[测试消息 & 标点！]]></Content><MsgId>8000000012345678901</MsgId></xml>";
const fakeFetch: typeof fetch = async () => Response.json({ errcode: 0, access_token: "sample-access", expires_in: 7200 });
const url = "/api/v1/channels/wecom-app/connect";

it("TC-905 only verified callbacks reach the configured app; replays produce no second action", async (t) => {
  const srv = await buildServer({
    seedDemoData: false, desktopSessionToken: "admin-test", debounceMs: 0,
    weComAppOptions: { fetchFn: fakeFetch },
  });
  t.after(() => srv.close());
  const headers = { authorization: "Bearer admin-test" };
  const { app, repo } = srv;
  const challenge = callbackFixture("challenge-42");
  assert.notEqual((await app.inject({ url: challenge.challenge })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/v1/channels" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url, headers, payload: { ...credentials, token: "" } })).statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url, headers, payload: { ...credentials, encodingAesKey: "wrong" } })).statusCode, 400);
  for (const payload of [credentials, { ...credentials, corpSecret: mask, token: mask, encodingAesKey: mask }]) {
    const result = await app.inject({ method: "POST", url, headers, payload });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().channel.config.token, mask);
    for (const secret of [callbackKey, callbackToken, credentials.corpSecret]) assert(!result.body.includes(secret));
  }
  const ok = await app.inject({ url: challenge.challenge });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body, "challenge-42");
  assert.match(ok.headers["content-type"] as string, /^text\/plain/);
  const valid = callbackFixture(inbound);
  for (const sample of [
    callbackFixture(inbound, { corp: "another" }),
    callbackFixture(inbound, { token: "not-ours" }),
    callbackFixture(inbound, { timestamp: 1 }),
    callbackFixture(inbound.replace("1000002", "9999999")),
    callbackFixture(inbound.replace("ww123456", "wwOther")),
    { url: valid.url, body: inbound },
    { url: "/api/v1/adapters/wecom/events", body: inbound },
  ]) {
    const res = await app.inject({ method: "POST", url: sample.url, headers: { "content-type": "text/xml" }, payload: sample.body });
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, res.body);
  }
  assert.equal(repo.listMessages().length, 0);
  for (const type of ["application/xml", "text/xml"]) {
    const res = await app.inject({ method: "POST", url: valid.url, headers: { "content-type": type }, payload: valid.body });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.body, "success");
  }
  await srv.orchestrator.waitForIdle();
  assert.equal(repo.listMessages().length, 1);
  assert.equal(repo.listMessages()[0].content, "测试消息 & 标点！");
  assert.equal(repo.listPendingActions().length, 1);
  const other = await app.inject({ method: "POST", url, headers, payload: { ...credentials, corpId: "wwAnother" } });
  assert.equal(other.statusCode, 409);
  await app.inject({ method: "POST", url: "/api/v1/channels/wecom-app/disconnect", headers });
  assert.notEqual((await app.inject({ url: challenge.challenge })).statusCode, 200);
});

it("TC-902 mixed simulator batches fail before any insertion and never route to real IM", async (t) => {
  const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
  t.after(() => srv.close());
  const item = { contactExternalId: "sample", contactName: "合成演练", content: "你好" };
  for (const channelId of ["qq-onebot", "wecom-local", "feishu-main", "wecom-app", "wechat-isolated", "missing"]) {
    const real = { ...item, channelId };
    for (const [path, payload] of [["inject", real], ["batch", { messages: [item, real] }]] as const) {
      const res = await srv.app.inject({ method: "POST", url: "/api/v1/simulator/" + path, payload });
      assert.equal(res.statusCode, 400, path);
    }
  }
  assert.equal(srv.repo.listMessages().length, 0);
  assert.equal(srv.repo.listContacts().length, 0);
  for (const path of ["events", "card-action"]) {
    const resp = await srv.app.inject({ method: "POST", url: "/api/v1/adapters/feishu/" + path, payload: { challenge: "sample" } });
    assert.notEqual(resp.statusCode, 200);
  }
});

it("TC-904 restore only active accounts after restart, retain intentional disconnect", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "echo-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "test.db");
  let handshakes = 0;
  const create = () => buildServer({
    dbPath, seedDemoData: false,
    weComAppOptions: { fetchFn: async (...args) => { handshakes++; return fakeFetch(...args); } },
  });
  let srv = await create();
  try {
    assert.equal((await srv.app.inject({ method: "POST", url, payload: credentials })).statusCode, 200);
    await srv.close();
    srv = await create();
    assert.equal(srv.repo.getChannelById("wecom-app")?.status, "offline");
    await srv.restoreConnections({});
    assert.equal(srv.repo.getChannelById("wecom-app")?.status, "online");
    assert(srv.weComAppAdapter.isConnected());
    assert.equal(handshakes, 2);
    const disc = await srv.app.inject({ method: "POST", url: "/api/v1/channels/wecom-app/disconnect" });
    assert.equal(disc.statusCode, 200);
    await srv.close();
    srv = await create();
    await srv.restoreConnections({});
    assert.equal(srv.repo.getChannelById("wecom-app")?.status, "offline");
    assert.equal(handshakes, 2);
  } finally { await srv.close(); }
});

it("TC-901 allowed web port follows the launcher; workbench management stays on loopback by default", async (t) => {
  const srv = await buildServer({ seedDemoData: false, allowedOrigins: ["http://127.0.0.1:3188"] });
  t.after(() => srv.close());
  const good = await srv.app.inject({ url: "/api/v1/channels", headers: { origin: "http://127.0.0.1:3188" } });
  assert.equal(good.statusCode, 200);
  assert.equal(good.headers["access-control-allow-origin"], "http://127.0.0.1:3188");
  for (const options of [{ remoteAddress: "192.0.2.10" }, { headers: { origin: "https://other.example" } }]) {
    const res = await srv.app.inject({ url: "/api/v1/channels", ...options });
    assert.equal(res.statusCode, 403);
  }
});

it("TC-906 manual edits are reusable only by the same contact, including the unclassified role", async (t) => {
  const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
  t.after(() => srv.close());
  const inbound = (id: string) => srv.orchestrator.ingestMessage({
    channelId: "sim-work", contactExternalId: id, contactName: id,
    externalMsgId: "msg-" + id, content: "明天的会能提前吗？",
  });
  const first = await inbound("example-A");
  const result = await srv.orchestrator.approveAction(first.action!.id, { finalText: "只给甲方的资料编号 W-427。" });
  assert(result.feedback);
  const second = await inbound("example-B");
  assert.equal((await srv.repo.searchStyleFeedback("unknown", "work", first.contact.id)).length, 1);
  assert.deepEqual(await srv.repo.searchStyleFeedback("unknown", "work", second.contact.id), []);
  assert.deepEqual(await srv.repo.searchStyleFeedback("unknown", "work"), []);
  assert(!JSON.stringify(second.action?.citations).includes("W-427"));
});

it("environment credentials stay out of SQLite even after explicit reconnect", async (t) => {
  const srv = await buildServer({
    seedDemoData: false, weComAppOptions: { fetchFn: fakeFetch },
    feishuOptions: {
      fetchFn: async () => Response.json({ code: 0, tenant_access_token: "fixture", expire: 7200 }),
      wsClientFactory: () => ({ async start() {}, close() {} }),
    },
  });
  t.after(() => srv.close());
  const env = {
    WECOM_CORP_ID: credentials.corpId, WECOM_AGENT_ID: credentials.agentId,
    WECOM_CORP_SECRET: credentials.corpSecret, WECOM_CALLBACK_TOKEN: callbackToken,
    WECOM_ENCODING_AES_KEY: callbackKey, FEISHU_APP_ID: "cli_sample",
    FEISHU_APP_SECRET: "example-feishu-secret", FEISHU_VERIFICATION_TOKEN: "example-verification",
  };
  await srv.restoreConnections(env);
  for (const [path, id] of [["wecom-app", "wecom-app"], ["feishu", "feishu-main"]]) {
    const request = (op: string) => srv.app.inject({
      method: "POST", url: "/api/v1/channels/" + path + "/" + op, payload: { fromEnv: true },
    });
    assert.equal(srv.repo.getChannelById(id)?.status, "online");
    assert.equal((await request("disconnect")).statusCode, 200);
    await srv.restoreConnections(env);
    assert.equal(srv.repo.getChannelById(id)?.status, "offline");
    const response = await request("connect");
    assert.equal(response.statusCode, 200, response.body);
    const saved = srv.repo.getChannelById(id)!;
    assert.equal(saved.status, "online");
    assert.equal(saved.config.fromEnv, true);
    assert.equal(saved.config.autoConnect, true);
    for (const value of [env.WECOM_CORP_SECRET, callbackToken, callbackKey, env.FEISHU_APP_SECRET, env.FEISHU_VERIFICATION_TOKEN]) {
      assert(!JSON.stringify(saved.config).includes(value));
      assert(!response.body.includes(value));
    }
    assert.equal((await srv.app.inject({
      method: "PATCH", url: "/api/v1/channels/" + id, payload: { config: { autoConnect: false } },
    })).statusCode, 400);
  }
});

it("TC-904 changing a provider, model endpoint or chat application requires fresh credentials", async (t) => {
  const srv = await buildServer({
    seedDemoData: false, weComAppOptions: { fetchFn: fakeFetch },
    feishuOptions: { fetchFn: async () => assert.fail("credential binding is checked locally") },
  });
  t.after(() => srv.close());
  const profile = {
    id: "test-only", provider: "mock", name: "test", baseUrl: "http://localhost:9991/v1", apiKey: "test-fixture-only",
  };
  const save = (value: Record<string, unknown>) => srv.app.inject({
    method: "PATCH", url: "/api/v1/settings", payload: { llmProfiles: [value] },
  });
  const created = await save(profile);
  assert.equal(created.statusCode, 200);
  const saved = created.json().settings.llmProfiles[0];
  assert.equal(saved.apiKey, mask);
  assert.equal((await save({ ...saved, name: "rename" })).statusCode, 200);
  for (const change of [{ provider: "ollama" }, { baseUrl: "http://localhost:9992/v1" }, { id: "copy" }]) {
    assert.equal((await save({ ...saved, ...change })).statusCode, 400);
  }
  for (const change of [{ baseUrl: undefined }, { id: "copy" }]) {
    const testResult = await srv.app.inject({ method: "POST", url: "/api/v1/settings/test-llm",
      payload: { profileId: profile.id, profile: { ...saved, ...change } } });
    assert.equal(testResult.statusCode, 400);
    assert(!testResult.body.includes(profile.apiKey));
  }
  assert.equal(srv.repo.findLlmProfileById(profile.id)?.apiKey, profile.apiKey);
  assert.equal((await save({ ...saved, baseUrl: undefined, apiKey: "replacement" })).statusCode, 200);

  assert.equal((await srv.app.inject({ method: "POST", url, payload: credentials })).statusCode, 200);
  const changed = await srv.app.inject({ method: "POST", url, payload: {
    ...credentials, agentId: "1000003", corpSecret: mask, token: mask, encodingAesKey: mask,
  } });
  assert.equal(changed.statusCode, 400);
  assert.equal(srv.repo.getChannelById("wecom-app")?.config.agentId, credentials.agentId);
  srv.repo.updateChannelStatus("feishu-main", "offline", null, { appId: "fixture", domain: "feishu", appSecret: "test-only" });
  const fsChange = await srv.app.inject({ method: "POST", url: "/api/v1/channels/feishu/connect",
    payload: { appId: "fixture", domain: "lark", appSecret: mask } });
  assert.equal(fsChange.statusCode, 400);
});
