# Security policy

## What matters most here

This is a client-side PDF signer. Its main promise is that a document opened in the tool is not sent anywhere. Reports that break this promise — any code path that transmits the document, its contents or a derivative of it — are the most relevant ones.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting instead: the **Report a vulnerability** button on this repository's Security tab.

This is a small project with one maintainer, so please allow some time for a response. If a report is confirmed, a fix will be released and the reporter is credited in the release notes unless they prefer otherwise.

## Supported versions

Only the latest release is supported.

## Known limitations, not vulnerabilities

- Signatures made with this tool are images placed on a page. They are not cryptographic digital signatures: there is no certificate, no timestamp and no tamper-evident seal, so a signed file can be edited afterwards like any other PDF. See the README.
- The on-page upload counter is a best-effort tripwire, not a sandbox. See "Privacy" in the README for exactly what it does and does not count.
- PDF parsing is done by pdf.js and pdf-lib, two widely used libraries with their own security processes. Vulnerabilities in them should be reported to those projects; here, they are updated by bumping the pinned versions in `package.json`.
