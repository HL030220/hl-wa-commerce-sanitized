import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { paymentConfig } from "../lib/payment-config"
import {
  reconciliationConfig,
  runStripePaymentReconciliation,
  sanitizeErrorMessage,
} from "../lib/stripe-reconciliation"

// 唯一 Stripe 自动请款持续对账定时任务（默认每分钟执行，使用单实例互斥锁防止重叠运行）
export default async function stripePaymentReconcileJob(container: MedusaContainer) {
  if (paymentConfig().mode !== "stripe") {
    return
  }
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    const summary = await runStripePaymentReconciliation(container, {
      source: "scheduled_reconcile",
      skipIfRunning: true,
    })
    if (summary.skipped && summary.reason === "reconciliation_already_running") {
      logger.info("Stripe payment reconciliation job skipped: previous run is still active.")
      return
    }
    if (summary.processedIncidents > 0 || summary.errorCount > 0) {
      logger.info(
        `Stripe payment reconciliation processed ${summary.processedIncidents} incident(s) with ${summary.errorCount} error(s) across ${summary.scannedIntents} candidate(s).`,
      )
    }
  } catch (error) {
    logger.error(`Stripe payment reconciliation job failed: ${sanitizeErrorMessage(error)}`)
    throw error
  }
}

export const config = {
  name: "stripe-payment-reconcile",
  schedule: reconciliationConfig().cron,
}
