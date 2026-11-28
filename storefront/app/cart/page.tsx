import type { Metadata } from "next";
import Storefront from "../storefront";

export const metadata: Metadata = {
  title: "Shopping Bag | HL",
  description: "Review the items in your shopping bag before checkout.",
};

export default function Page() {
  return <Storefront page="cart" />;
}
