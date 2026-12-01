# Changelog

## 0.6.5

- Keep the shared credential lock until the instance that rotated the OAuth token can save it.
  Other instances can resume with the saved credential without exchanging the spent grant.
- Recover in the same MCP process after the lock directory becomes writable again. A failed
  lock cleanup preserves the original error and can be retried.
- Remember an HTTP 401 even if reading the credential fails. A failed logout also keeps the
  rejection in effect, so subsequent calls cannot resend the rejected token.

## 0.6.4

- Keep rotated OAuth credentials in the running MCP process if saving fails. After storage
  recovers, retry the save without exchanging the spent refresh token or opening browser login.
- Stop sending a read-only access token once the service rejects it with HTTP 401. Status reports
  the rejection even before expiry. Restore write access or supply a renewed credential to resume.

## 0.6.3

- Treat ambiguous business errors from paid OCR, conversion, and translation submissions as unsafe
  to retry. Credits may already have been charged even if preparing the result failed.
- Report read-only credentials with `auto_refresh: false` and the current access token deadline.
  After expiry, report the storage issue so agents can request write access or a renewed credential.
- Recover legacy OAuth lock files on Linux using kernel process information, including on hosts
  without `ps`.
- Reject POSIX credential files that remain writable by the group or other users after a permission
  repair attempt. Private read-only credentials remain usable.

## 0.6.2

- Flag uncertain paid OCR, conversion, and translation submissions when a response is lost. The
  document services skill directs agents to check task history before submitting the file again.
- Reuse valid OAuth credentials from read-only storage for status checks, login, and cloud calls.
  Check write access before rotating a refresh token.
- Recover stale credential locks after PID reuse while respecting active locks from 0.6.1 clients.

## 0.6.1

- Report whether browser login is required and when the current access token expires. The document
  services skill now explains automatic renewal during long tasks. Calling login again reuses a valid grant.
- Fix unnecessary reauthorization at the original 30-day cutoff, including for credentials saved by older versions.
- Coordinate refreshes across MCP processes sharing a credential. Concurrent requests and delayed
  HTTP 401 responses reuse the refreshed access token.

## 0.6.0

- Add local DOCX/PPTX-to-PDF, document scanning and six enhancement modes, scanned PDF generation,
  and analyzed/structured watermark removal.
- Add RealESRGAN photo/anime upscaling, SlimSAM point-guided cutout with editable masks,
  and per-object outline/light/movement animation exported as GIF or MP4.
- Add target-size PDF/image compression, dimension controls, and content-aware PDF image handling.
- Add cloud translation PDF output and local result handoff suggestions. Local OCR is excluded.
- Pin all new runtime/model/font downloads by HTTPS URL, size and SHA-256; keep files local and
  publish outputs through the existing no-overwrite transaction.

## 0.5.0

- Rename the product and plugin identifier to Baimiao Toolbox (`baimiao-toolbox`).
- Use the host-neutral `documents:process` OAuth scope.
- Stream runtime downloads and verify them incrementally.
- Route local operations through a shared handler registry.
- Share artifact transactions across local media and MCP result publishing.
- Isolate OCR input preparation behind a dedicated module.
