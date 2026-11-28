import type { Metadata } from "next";
import Storefront from "../storefront";

export const metadata: Metadata = {
  title: "Order Confirmation | HL",
  description: "View your order number and total.",
};

export default function Page() {
  return <Storefront page="success" />;
}
