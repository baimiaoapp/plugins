---
name: baimiao-document-services
description: Use OAuth-authorized Baimiao remote services for image OCR, PDF-to-Office/Markdown conversion, and PDF translation. Use for text, LaTeX, or table recognition from supported images; converting PDFs to DOCX, Markdown, PPT, or Excel; translating PDFs; and Baimiao login, logout, or account-service routing. Trigger for equivalent Chinese or English requests. Do not use for local PDF page editing, compression, image editing, GIF, or video workflows.
---

# Baimiao Document Services

Use the Baimiao MCP tools for remote OCR, document conversion, and translation. Remote processing
uploads the selected file; never imply that these operations happen locally. Preserve every input
and refuse to overwrite an existing output.

## Run The Workflow

1. Resolve the input and any requested output to absolute paths.
2. Call `get_baimiao_execution_plan` first when the execution boundary or supported operation is
   unclear.
3. Before a start tool, state the absolute input path that will be uploaded and that credits may be
   used. The user's OAuth approval is upload consent, so do not request a second per-call consent.
4. Start the matching operation:
   - Use `start_baimiao_conversion` for PDF to `docx`, `markdown`, `ppt`, or `excel`.
   - Use `start_baimiao_translation` with a target language, `normal` or `compare` mode,
     and `output_format: "word"` (default) or `"pdf"`.
   - Use `start_baimiao_ocr` for `text`, `latex`, or `table` recognition.
5. Poll `get_baimiao_task`; do not hold one tool call open for a long conversion.
6. For file results, call `save_baimiao_result` with a new absolute output path and verify that it
   exists before presenting it.

## Handle Formats And Results

Read [references/service-capabilities.md](references/service-capabilities.md) when checking OCR input
formats, result formats, download limits, translation language codes, or exact website routes.

## Handle Authentication And Browser Fallback

Continue submissions, polling, and downloads under the existing grant. When `auto_refresh: true`,
access tokens renew on use, including during long batches. In `get_baimiao_auth_status`,
`access_token_expires_at` (also returned as `expires_at`) describes only the current access token.
With `reason: "credential_store_read_only"`, the current token is usable until that deadline
while `authenticated: true`. Once it expires or a call returns `OAUTH_STORE_READ_ONLY`, report that
the credential owner must enable writes or provide a renewed credential. If `access_token_rejected: true`,
the service has already refused this token even if its deadline is in the future. Keep browser login closed.

If `OAUTH_SAVE_PENDING` is returned, the issuer has already refreshed the credential. Keep the MCP
process running, resolve the storage error, then call `get_baimiao_auth_status` in that same process
to retry saving the new credential before resuming work. If another instance reports `OAUTH_BUSY`
during recovery, finish the save in the instance that reported `OAUTH_SAVE_PENDING`, then retry.
For `OAUTH_UNSAFE_CREDENTIAL_PERMISSIONS`, ask the owner to remove group and other write access.

Call `login_baimiao` only when the status reports `login_required: true` or a tool returns
`AUTH_REQUIRED` or `OAUTH_REAUTH_REQUIRED`. The system browser handles consent and the local
callback. After successful login, retry the interrupted operation once. If it still requires login
or the user declines consent, report the outcome and stop the login flow. Use `logout_baimiao` when the user asks to disconnect the account.

Retry status checks and downloads after transient failures. Retry a start tool only when the
failure confirms the paid request was never accepted, such as an authorization failure before
submission. If a start call times out, loses its response, or returns `SUBMISSION_OUTCOME_UNKNOWN`,
the service may already have processed the file and charged credits, even when it returned a business error. Poll an available task ID or check the account's
task history. If the outcome cannot be verified, report it and stop. Do not automatically submit
the file again through MCP or the browser.

If MCP is unavailable, use the browser route documented in the service reference. Browser fallback
uploads remain user-driven in the UI. Reuse the user's existing browser login; never ask for access
tokens, passwords, verification codes, payment data, or session cookies.

Require explicit user confirmation immediately before purchases, redemption, account mutation, or
any action that consumes credits when the UI discloses a charge.

## Continue Locally

After saving a result, pass its verified path to the local-media skill for local PDF editing,
compression, or DOCX/PPTX-to-PDF conversion. Keep each intermediate file and choose new output paths.
Do not automatically submit a second cloud job when only local follow-up processing was requested.
