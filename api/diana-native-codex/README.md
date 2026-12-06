# Diana Direct with subscription Codex

The official CLI only prepares the result. Diana Direct in ERP owns reading Instagram, determining the next action, sending a reply and verifying delivery. The private Worker never receives an Instagram credential and has no public route.

The Cloudflare image uses an authorized ChatGPT Business or Enterprise Codex workspace access token. `DIANA_CODEX_WORKSPACE_ACCESS_TOKEN` is a runtime Worker secret. On every cold start the image feeds it to the official CLI over stdin and verifies the resulting login before starting HTTP. `DIANA_CODEX_INGRESS_KEY` authenticates the internal container connection. Neither value belongs in the image, source, prompts or logs. Provision this as part of the organization’s single Codex holder. A persistent host can use `server.mjs` with its own already-authorized ChatGPT CLI login.

Before routing live Direct traffic, deploy from the exact approved `main` revision with the private `DIANA_NATIVE_CODEX` service binding to the `NativeCodexService` entrypoint. Keep `DIANA_NATIVE_CODEX_ACTIVE` unset. Run the ERP’s fixed Direct subscription and CORE tests with the existing subscription-check authentication and `X-Diana-Inference: native`. Repeat a fixed test after the container has gone idle to confirm cold start. These tests use fictional conversations and have no send path.

Enable `DIANA_NATIVE_CODEX_ACTIVE=enabled` only after both tests succeed in the deployed account. Verify the three-minute read cadence and the exact Meta receipt of the first naturally eligible reply. If the native path fails, remove the activation value. Keep the Direct queue and its delivery receipts for reconciliation. Meta’s automated reply window still applies to the backlog.
