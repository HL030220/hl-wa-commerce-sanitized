> **Language:** **English** | [简体中文](README.zh-CN.md)

# n8n Order-Lookup Workflow

`order-lookup.json` targets n8n **2.48.7** and exposes a private-network entrypoint at `POST /webhook/wa-order-lookup`. It accepts only `{taskId, text, taskToken}` and returns only `{intent}`. The webhook must be restricted to private-network callers and never exposed publicly.

## Configuration & Import

1. Import `order-lookup.json`. In the classifier HTTP node, set the OpenAI Chat Completions–compatible URL of a trusted private classification proxy and adjust `model` as required by the proxy (keep model credentials inside the proxy). In the restricted order-lookup tool node, configure the fixed WhatsApp private API URL, e.g. `http://whatsapp:9012/internal/ai/order-lookups`.
2. In n8n, create a Header Auth credential with Header Name `Authorization` and Header Value `Bearer ` followed by the same `WA_N8N_WEBHOOK_TOKEN` configured on the WhatsApp service. Select this credential on the webhook trigger node. The exported workflow contains only a placeholder credential ID.
3. Save and publish the workflow. Point WhatsApp's `WA_N8N_WEBHOOK_URL` to the production path `/webhook/wa-order-lookup` (use `/webhook-test/wa-order-lookup` only while debugging in the editor).
4. The classification proxy receives `{model, temperature, messages}` where `messages` contains only the fixed classification prompt and the customer `text`. It must return a JSON string in `choices[0].message.content`, such as `{"intent":"lookup_order"}`. Only the three defined intents are permitted; malformed payloads, model HTTP errors, or tool HTTP errors fail the execution so the WhatsApp service falls back to human handoff. Restrict request logging, timeouts, and network access on the proxy.

The lookup tool request targets the fixed WhatsApp private API URL, and both workflow HTTP requests disable redirects. The Bearer token comes from the current task, and the JSON body contains only a decimal `orderNumber`. Whether the tool returns `matched`, `unavailable`, or `error`, the workflow returns intent `lookup_order`; the WhatsApp service reads the persisted task summary to reply or escalate. Order digits must immediately follow `#`, `order`, `order number`, `订单`, `订单号`, or `单号`. Multiple candidates or unmarked numbers prompt for an order number; out-of-range or zero values escalate to human handoff.

Whenever the classifier returns `lookup_order` or `ask_order_number`, the workflow re-checks the message text for an order number. When exactly one valid order number is found (for example extracting `123` from `Could you tell me where order #123 is?`), it calls the restricted lookup tool. A `handoff` result returns the handoff intent directly.

The workflow disables saving both successful and failed execution data. At the deployment layer, also disable request-body and `Authorization` logging across reverse proxies, classification proxies, and HTTP logs, and restrict access to the n8n admin UI. Because manual editor runs may retain execution data, use only synthetic inputs during debugging and purge data per deployment policy.

## Local Logic Checks

Run `node --test n8n-workflows/order-lookup.test.cjs` from the repository root. `generate.cjs` maintains the exported workflow JSON; after modifying the generator, run `node n8n-workflows/generate.cjs` and re-run the test suite. This check does not replace importing, publishing, and running integration verification in pinned n8n against a mock classifier and tool endpoint.

## Mock Classifier

Run `node n8n-workflows/mock-classifier.cjs`, which listens on `127.0.0.1:19043/v1/chat/completions` by default (override via `MOCK_CLASSIFIER_PORT`). Messages mentioning refunds, complaints, or human support return `handoff`; messages containing an explicit order number return `lookup_order`; all other messages return `ask_order_number`. Messages containing `[mock-fail]` return HTTP `503`. See [Stage 4 Acceptance Record](../docs/en/stage4/acceptance-record.md) for dual-channel test results and replay instructions.
