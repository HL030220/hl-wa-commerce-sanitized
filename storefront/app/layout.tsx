import type { Metadata } from "next";
import "./style.css";
import TelegramChatWidget from "./telegram-chat-widget";

export const metadata: Metadata = {
  title: "HL | Everyday Goods",
  description: "Everyday essentials delivered across Malaysia.",
  referrer: "no-referrer",
};
export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en-MY"><body>{children}<TelegramChatWidget /></body></html>;
}
