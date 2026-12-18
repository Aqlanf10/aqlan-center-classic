# Signed, single-file Classic device backup selection

Status: review candidate for Classic 6d7bc8b only. Not shipped, not connected to Railway, and not a claim that the existing user backup is accepted.

## File and trust policy

- The private source exporter produces one `.aqlanrestore` file. It contains the original compatible `.tar.gz` bytes, unchanged, preceded by an ASCII magic marker, a four-byte unsigned big-endian byte count, and the canonical UTF-8 JSON authorization. The browser reads only the small header before starting and slices the original archive into the existing bounded upload chunks.
- The source issuer signs the version, product, SHA-256 of the entire compressed archive and byte count with Ed25519. The signature also binds the source scope and key identifier. No archive date, file name, or owner-supplied checksum is an authority. State persists the verified proof; resumptions and apply recheck the current trusted key and the archive's exact SHA-256 before any target write. The existing archive/schema, authorization, target-isolation, and patient-numbering protections remain active.
- Classic receives only public keys via `DEVICE_RESTORE_TRUSTED_SIGNING_KEYS`. Configure a JSON list with entries `{"source":"clinic-export","keyId":"k1","publicKey":"<base64url Ed25519 SPKI DER>" }`. Sources and key IDs are short lowercase identifier strings. Invalid or duplicate key entries disable the route. Keep the signing private key outside Classic; do not accept uploads from browsers into a signer, or publish a generic signing API.
- Owner selects one signed file, confirms upload, then separately confirms application to the isolated target. Existing explicitly authorized legacy `.tar.gz` remains accepted only when both current server-side length and digest pins match. A historical archive without a signature has no automatic authenticity evidence. Recover a verified recorded copy from its originating source or independently verify its provenance before an authorized source operator packages it; do not sign a file merely because a requester presents it. No date or single per-archive environment pin is required for the signed path.

## Exporter integration (not deployed)

`wrapTrustedDeviceExport` prepares the single signed file on a trusted source host from a finished local export controlled by that host. Pass an operator-controlled output directory and an Ed25519 private `KeyObject` from that host's secure signing boundary. Use a fresh output name. The helper opens the finished export twice and verifies that the copied bytes match the bytes signed before releasing the new file, without modifying or replacing the original.

Deploy the integration only after confirming how the authorized host proves archive provenance and protects the key. A portable local signer implementation is here; the existing live download/export button is intentionally untouched. Owner may select any signed compatible export from the configured trusted issuer, subject to the existing limits and a fresh isolated target. A successful restore does not repoint Classic automatically.

## Test scope

Two archives with different manifest dates, generated from normal SQL/manifest fixtures, each use the same source key and unpinned trust configuration. Tests exercise real wrapping, one-file parsing, signed authorization, private upload/chunking, SHA verification, owner reassertion and real archive validation; PostgreSQL connection/preflight and the final application writes are mocked in this new unit test. Existing legacy unit tests are also run. These are not evidence of hosted target readiness or production approval.
