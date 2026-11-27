import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { InboundTextEvent } from "./providers/types.ts";

export type ActivationInboundEvent = InboundTextEvent & { activationEnvelope?: string };

export function createActivationEnvelope(secret: string) {
  const key = createHmac("sha256", secret).update("WhatsApp inbound activation envelope v1").digest();
  const context = (event: InboundTextEvent) => Buffer.from(JSON.stringify([
    event.provider, event.accountId, event.messageId, event.senderE164,
  ]));
  return {
    seal(event: InboundTextEvent, token: string) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(context(event));
      const ciphertext = Buffer.concat([cipher.update(token, "ascii"), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
    },
    open(event: ActivationInboundEvent) {
      if (!event.activationEnvelope) return null;
      const envelope = Buffer.from(event.activationEnvelope, "base64url");
      if (envelope.length !== 44) return null;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, envelope.subarray(0, 12));
        decipher.setAAD(context(event));
        decipher.setAuthTag(envelope.subarray(12, 28));
        return Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString("ascii");
      } catch {
        return null;
      }
    },
  };
}
