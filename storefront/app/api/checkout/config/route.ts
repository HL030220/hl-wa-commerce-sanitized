import {
  fetchCheckoutPaymentSettings,
  noStoreJson,
  PublishableKeyMissingError,
} from "../../../lib/hl-bff";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const config = await fetchCheckoutPaymentSettings();
    return noStoreJson(config);
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Checkout configuration is temporarily unavailable" }, 503);
  }
}
