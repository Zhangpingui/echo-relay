"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { KeyRound } from "lucide-react";
import { getApiBaseUrl, getHealth, initializeRuntimeApiConfig, unlockWorkbench } from "@/lib/api";
import { isTauriDesktop } from "@/lib/desktop-bridge";

export function ApiAccess({ children }: { children: ReactNode }) {
  const [state, setState] = useState<"checking" | "locked" | "ready" | "offline">("checking");
  const [attempt, retry] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const lock = () => {
      if (!isTauriDesktop()) setState("locked");
    };
    window.addEventListener("echorelay:unauthorized", lock);
    void (async () => {
      try {
        const { hasToken } = await initializeRuntimeApiConfig();
        const needsKey = !hasToken && !isTauriDesktop() && (await getHealth()).authRequired;
        if (!cancelled) setState(needsKey ? "locked" : "ready");
      } catch {
        if (!cancelled) setState("offline");
      }
    })();
    return () => {
      cancelled = true;
      window.removeEventListener("echorelay:unauthorized", lock);
    };
  }, [attempt]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const token = String(new FormData(form).get("key") || "").trim();
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      await unlockWorkbench(token);
      form.reset();
      setState("ready");
    } catch (e) {
      setError(e instanceof Error ? e.message : "连接失败，请重试。");
    } finally {
      setBusy(false);
    }
  };

  if (state === "ready") return children;
  if (state === "checking") return <div role="status" className="p-5 text-sm text-neutral-500">正在连接工作台…</div>;
  return (
    <main className="grid min-h-screen place-items-center bg-neutral-50 p-4">
      <section className="surface-panel w-full max-w-sm p-6 shadow-sm">
        <div className="mb-4 flex items-center gap-2 text-sm font-semibold"><KeyRound size={17} />EchoRelay</div>
        <h1 className="text-xl font-semibold">{state === "locked" ? "解锁工作台" : "无法连接工作台"}</h1>
        <p className="mt-2 break-all text-sm text-neutral-500">{getApiBaseUrl()}</p>
        {state === "offline" ? (
          <button className="mt-5 rounded-lg bg-neutral-900 px-4 py-2 text-sm text-white"
            onClick={() => { setState("checking"); retry((v) => v + 1); }}>重新连接</button>
        ) : (
          <form onSubmit={submit} className="mt-5 space-y-3">
            <label className="block text-sm" htmlFor="admin-key">管理令牌</label>
            <input id="admin-key" name="key" type="password" autoComplete="off" required className="workbench-input w-full" />
            <p className="text-xs leading-5 text-neutral-500">请核对上方服务地址，再输入部署时设置的 ECHORELAY_ADMIN_TOKEN。刷新或关闭页面后需重新输入。</p>
            {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
            <button disabled={busy} className="w-full rounded-lg bg-neutral-900 p-2.5 text-sm font-semibold text-white disabled:opacity-50">
              {busy ? "正在验证…" : "进入工作台"}
            </button>
          </form>
        )}
      </section>
    </main>
  );
}
