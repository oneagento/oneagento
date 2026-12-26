# Security

## Report a problem

Please report a vulnerability in private, not in a public issue: on GitHub, open the **Security** tab of this repository
and choose **Report a vulnerability**. Only the maintainers can read it.

These help most:

- What somebody can do with it, and what they need for it: an account, a paired device, only a web page the agent reads.
- The steps, with the profile (`personal`, `public_chatbot`, …) and the settings that matter.
- The version (`agento version`).

Leave out real keys, tokens and conversations. A made-up instance is enough: `agento init --home <new folder>`.

Please give us time to release a fix before you publish the problem. We name you in the release notes if you like.

## Versions

Fixes go into the newest release. All packages and Docker images of a release have the same version, so update them together.

## What counts

Yes, for example:

- Somebody reads or changes conversations, memory or files that are not theirs, or does more than their role allows.
- Text the agent reads makes it do something that should have needed an approval, or that its tools do not allow.
- An approved call does something other than what was shown.
- A file tool leaves its folder, or a tool reaches a private address that was not allowed.
- A key or token turns up in a log, an answer or an error message.

No, because it is known and written down:

- The model says something wrong or impolite, or follows a hidden instruction without getting past a limit.
- What a shell command does that you approved, or allowed for the conversation. It runs with the rights of OneAgento's account.
- Anything that needs access to the account OneAgento runs under, or its folder.
- A danger that `agento security check` names and that somebody accepted in `security.accept_risks`.

[Who may do what](site/explanation/security.md) explains the limits, and the
[threat model](docs/architecture/15-threat-model.md) what was considered and what is still open.

## What a release is made of

Each release has a list of all its parts with versions, checksums and licences (SBOM, CycloneDX: `sbom.cdx.json`). Every change is
checked for known vulnerabilities in them, and new versions are proposed every week.
