import AdBannerSlot from "./ad-banner-slot";
import Storefront from "./storefront";

export const dynamic = "force-dynamic";

export default function Home() {
  // 在服务端读取运行时配置，容器重新创建时无需重新构建商城。
  const { NEXT_PUBLIC_ADS_API_URL } = process.env;
  const apiUrl = NEXT_PUBLIC_ADS_API_URL?.trim();
  return <Storefront page="shop" banner={apiUrl ? <AdBannerSlot placement="home_top" apiUrl={apiUrl} /> : null} />;
}
