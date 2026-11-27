import type { Metadata } from "next";
import Storefront from "../storefront";

export const metadata: Metadata = {
  title: "Checkout | Everyday Goods MY",
  description: "Enter your delivery details and pay in Malaysian ringgit.",
};

export default function Page() {
  return <Storefront page="checkout" />;
}
