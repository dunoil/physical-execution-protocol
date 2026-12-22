# Gate 3 Dependency Report (22 Dec 2026)

Approved exact versions, no ranges, installed with --save-exact.
Install used --legacy-peer-deps because of the pre-existing documented
@stellar/mpp peer conflict (see BUKTI.md); the two new packages
themselves have no peer or runtime dependencies.

| Package | Version | License | Runtime deps | Registry integrity |
|---|---|---|---|---|
| jpeg-js | 0.4.4 | BSD-3-Clause | none ({}) | sha512-WZzeDOEtTOBK4Mdsar0IqEU5sMr3vSV2RqkAIzUEV2BHnUfKGyswWFPFwK5EeDo93K3FohSHbLAjj0s1Wzd+dg== |
| pngjs | 7.0.0 | MIT | none | sha512-LKWqWJRhstyYo9pGvgor/ivk2w94eSjE3RGVuzLGlr3NmD8bf7RcYGze1mNdEHRP6TRP6rMuDHk5t44hnTRyow== |

Pre-install inspection: npm pack tarballs listed and extracted in /tmp;
contents are pure JavaScript (jpeg-js: index.js, lib/decoder.js,
lib/encoder.js, LICENSE, README, types; pngjs: lib/*.js, browser.js,
LICENSE, README, CHANGELOG). No native binaries, no install scripts
relied upon, no network/child_process use in library code paths used.

Security audit: `npm audit` online endpoint returned 403 policy_denied
from the managed registry proxy (POST /-/npm/v1/security/audits/quick
not permitted), so the online audit could not run in this environment.
`npm audit --offline` reported: found 0 vulnerabilities. This is
recorded honestly; an online audit should be re-run where permitted.

Known risks:
- jpeg-js decode is fully synchronous CPU work. Mitigated by running it
  only inside bounded worker_threads with dimension/pixel pre-limits,
  decode timeout with worker termination, and concurrency/queue caps.
  Last registry modification 2022-10-31; maintenance is slow.
- pngjs upstream maintenance risk: single maintainer, last registry
  modification 2023-02-20 for 7.0.0. Mitigated by sync read inside the
  same bounded workers, CRC checking enabled, strict pre-decode limits,
  and fail-closed handling. Replacement would be isolated to
  lib/decode-worker.mjs.
