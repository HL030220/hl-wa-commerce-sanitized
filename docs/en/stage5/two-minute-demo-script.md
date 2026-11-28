> **Language:** **English** | [简体中文](../../stage5/两分钟演示脚本.md)

# Two-Minute Demo Script

The recorded local simulation demo is a 2-minute silent walkthrough featuring subtitles, live storefront checkout, and redacted replay outputs (using test order #5 for storefront checkout and confirmation regression runs #1 and #2 from the same isolated environment for dual-channel sends).

Before presenting, prepare test orders, operator permissions, the published n8n workflow, and active channels. State clearly whether the run uses "mock gateways & mock classifier" or "live Meta / Evolution test numbers"—never present local simulations as live handset delivery. Never display tokens, full phone numbers, or raw customer message bodies. Timings below are suggested guidelines:

| Time | Action & Talking Points | Evidence to Show |
| --- | --- | --- |
| 0:00–0:20 | Walk through the storefront and MYR catalog; explain the HL commerce base and custom WhatsApp, order-lookup, and durable-delivery modules. | Storefront homepage; note test payment mode. |
| 0:20–0:45 | Complete a test checkout with WhatsApp updates opted in, then open the matching order in HL Admin. | Identical order number and MYR total across confirmation page and HL Admin. |
| 0:45–1:05 | Show the notification job and gateway receipts (plus test handset delivery on live channels). | Same order number, job state, and redacted receipt; clearly label simulated runs. |
| 1:05–1:25 | Send a natural-language order query from the order owner's number, then trigger handoff via a different number or forged number in message text. | Order status reply, uniform handoff confirmation, and redacted handoff queue. |
| 1:25–1:45 | Demonstrate AI muting during handoff, operator reply, and post-close recovery. | Queue, reply job, and close audit (Meta text requires an open 24h window). |
| 1:45–2:00 | Show failed job / fault-replay evidence; explain `unknown` verification before resending and legacy job routing after channel switch. | Job attempts, resolution audit, or clearly labeled [Stage 3 Fault Evidence](../stage3/acceptance-record.md). |

Explicitly mark any uncovered live items as pending verification; local simulations and Compose config checks do not replace live handset and container cold-start evidence.
