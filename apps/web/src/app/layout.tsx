import type { Metadata } from "next";
import type { ReactNode } from "react";
import { connection } from "next/server";
import { ApiAccess } from "./ApiAccess";
import "./globals.css";

export const metadata: Metadata = {
  title: "EchoRelay 托管工作台 · Pi Agent 只读协同引擎",
  description:
    "个人自托管多平台 IM Agent 自动回复与人机协同审批工作台：确定性策略硬闸、只读 Pi Agent 查证轨迹、AI 一键润色与修改即学习闭环。",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  let apiOrigin: string | undefined;
  if (process.env.ECHORELAY_STATIC_EXPORT !== "true") {
    await connection();
    apiOrigin = process.env.ECHORELAY_WEB_API_ORIGIN;
  }
  return (
    <html lang="zh-CN">
      <head>{apiOrigin && <meta name="echorelay-api" content={apiOrigin} />}</head>
      <body className="min-h-screen antialiased selection:bg-blue-100 selection:text-blue-900">
        <ApiAccess>{children}</ApiAccess>
      </body>
    </html>
  );
}
