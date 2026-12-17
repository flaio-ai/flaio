# Security policy

## Supported versions

Security fixes go into the latest minor release of `flaio-cli` on npm. Please upgrade to it before reporting, and check whether the issue still happens there.

| Version                                     | Supported |
| ------------------------------------------- | --------- |
| Latest minor (`npm view flaio-cli version`) | Yes       |
| Older versions                              | No        |

## Reporting a vulnerability

Please do not open a public issue, pull request or discussion for a security problem.

Report it privately through GitHub: open the repository's **Security** tab and click **Report a vulnerability**. This creates a private advisory that only you and the maintainers can see.

Please include:

- the `flaio-cli` version, your OS and Node.js version, and the agent CLI involved, if any;
- what an attacker can do and what they need for it (local access, a network position, a teammate account and so on);
- steps or a small proof of concept that reproduces it.

## What to expect

- We confirm we've received the report within 3 working days.
- We assess it and tell you whether we accept it, and our planned fix timeline, within 10 working days.
- We keep you updated while we work on a fix, and we credit you in the advisory when it's published unless you ask us not to.
- Please give us a reasonable time to release a fix before you disclose the issue publicly. We'll agree a disclosure date with you.
