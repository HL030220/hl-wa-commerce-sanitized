import type { Metadata } from "next";
import "./style.css";

export const metadata: Metadata = {
  title: "HL | Everyday Goods",
  description: "Everyday essentials delivered across Malaysia.",
};
export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en-MY"><body>{children}</body></html>;
}
