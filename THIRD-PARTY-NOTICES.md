# Third-party notices

## MailLite

- User-provided project: https://github.com/jzPPP3333/MailLite
- Resolved repository when reviewed: https://github.com/jzPPP3333/MailLite
- Reviewed snapshot: `4a6dbe70667f204e9fd1fb128e604e848465259e` (2026-12-06).
- Relevant reference: `internal/otp/extractor.go`, `internal/otp/extractor_test.go`, and README privacy/OTP design.
- Seek Mail's `mail-smart-actions.ts` is a TypeScript adaptation of the local OTP / verification-link concept and conservative contextual matching approach, with independently written bounded parsing, ambiguity handling, injectable action ports, and native reader UI. Some fixture scenarios are derived from the upstream test categories. The Go server, React frontend, transport, push/translation integrations and installer are not embedded, installed, or executed.
- Attribution is retained conservatively for this adaptation. Upstream performance/accuracy claims do not describe Seek Mail and have not been adopted as measured results.

### MailLite license

MIT License

Copyright (c) 2026 jzPPP3333 & MailLite Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Duo Translator — product reference

- User-provided project: https://github.com/linuxscreen/duo-translator
- Repository resolved when reviewed: https://github.com/linuxscreen/duo-translator
- Reviewed snapshot: `master@dda732a`, upstream version v2.2.7 (reviewed 2026-12-07).
- Upstream license: GNU General Public License v3.0; see https://github.com/linuxscreen/duo-translator/blob/dda732a/LICENSE.
- Seek Mail's new `mail-language-*` modules are independently written Scripting implementations of bilingual reading, selection/paragraph handling and explicitly triggered writing-assistance product requirements. Upstream extension source, prompt text, CSS, branding, browser/DOM adapters and dependencies are not embedded or distributed with this integration. No claim is made that this reproduces every Duo feature or satisfies future licensing obligations if upstream implementation is later incorporated.
- Upstream public/undocumented web translation endpoints, dictionary scrapers, cloud sync and video-subtitle services are not used. Provider usage and retention policies are independent of the repository license.
