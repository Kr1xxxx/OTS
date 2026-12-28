# Third-party notices

Bundled @wppconnect/wa-js 4.5.0 is distributed unchanged under Apache-2.0. Preserve chrome-extension/whatsapp-sync/vendor/LICENSE and vendor/SOURCE.json.

WA-JS is an unofficial WhatsApp integration project, not Meta's official API. Its inclusion is not a warranty of compatibility or account safety. Playwright is an npm development dependency; its license remains in the installed dependency package. Swift platform frameworks and the bundled-on-build Node.js runtime retain their upstream terms.

The Rust backend (server-rs/, not in the app yet) is built from crates of crates.io, listed with their versions in server-rs/Cargo.lock: SQLite (public domain) through rusqlite and libsqlite3-sys (MIT); base64, flate2, getrandom, hmac, indexmap, libc, regress, rustls, sha2, url and what they depend on (MIT or Apache-2.0); ring (Apache-2.0 and ISC), rustls-webpki and untrusted (ISC); subtle and brotli-decompressor (BSD-3-Clause; brotli-decompressor also MIT); encoding_rs (MIT or Apache-2.0, and BSD-3-Clause for the WHATWG tables); Mozilla's list of certificate authorities in webpki-roots (CDLA-Permissive-2.0); ICU4X (Unicode-3.0), foldhash (Zlib). `cargo deny` in CI refuses any other licence (server-rs/deny.toml). The full texts go into the app together with the program.

The interface styles in trade-order-system.html (`ots-ui-v2`) port design tokens and interaction patterns, rewritten in plain CSS/JS, from:

- Arc UI library (https://github.com/kuratlielia/arc-library), MIT License: color, spacing, radius, shadow and motion tokens, including the spring easing curve.
- Evil Buttons (https://github.com/radiumcoders/evil-buttons), Apache-2.0: hold-to-confirm and morph-status button behavior.
- Calends (https://github.com/imetn/calends), MIT License, Copyright (c) 2026 Calends contributors: the layout of the renewals calendar page (month grid with day totals and stacked icons, picked-day cards, month report with the change against last month and six monthly bars, the month's charge list grouped by day, the year view of twelve small months) and the smaller cents in large amounts.
- AutoAnimate (https://github.com/formkit/auto-animate), MIT License, Copyright 2022 FormKit Inc.: how rows and cards slide, appear and fade when a list is drawn again (`uiFlow`).
- Magic UI, animated-theme-toggler (https://github.com/magicuidesign/magicui), MIT License, Copyright (c) Magic UI: the circle that spreads the new theme from the button (`uiRevealTheme`).
- Lucide Animated (https://github.com/pqoqubbw/icons), MIT License, Copyright (c) 2024-2026 pqoqubbw: the hover movements of the button icons and the drawn check mark.

The brand marks on the renewals page (the `#b-…` symbols in trade-order-system.html) are SVG paths from the sources below. Since 2026-12-10 every path is rewritten by SVGO with fewer decimals (one, or two where one would change how the mark looks at 48 px); the shapes are otherwise unchanged except where noted.

- Simple Icons 16.39.0 and 16.40.0 (https://simpleicons.org, https://github.com/simple-icons/simple-icons), CC0 1.0 Universal; brand colours from its data file. Some marks are no longer in the current release and come from earlier releases under the same CC0 licence: Amazon, Canva, Slack, Walmart and the Woo mark from 14.15.0, LinkedIn from 12.4.0 and Zapier from 8.15.0. The Walmart mark is the spark cut out of that release's Walmart logo.
- Lobe Icons, package @lobehub/icons-static-svg 1.107.0 (https://github.com/lobehub/lobe-icons), MIT License, Copyright (c) LobeHub: the marks of OpenAI, Claude, Gemini, DeepSeek, Kimi, Qwen, Doubao, Zhipu, Midjourney, Grok, Perplexity, Cursor, Windsurf, Trae, GitHub Copilot, Poe, OpenRouter, Suno, Kling, Manus, ElevenLabs, Runway, Alibaba Cloud, Tencent Cloud, Volcengine, AWS, Azure, Adobe, CapCut, Microsoft, Microsoft Copilot, Meta AI, Mistral, Wenxin (文心一言), Yuanbao (腾讯元宝), MiniMax, Hailuo (海螺), Jimeng (即梦), Vidu, Sora, Luma, Pika, Ideogram, Stability AI, FLUX, Krea, Recraft, Monica, NotebookLM, Dify, Coze, Lovable, Replit and v0.
- Ant Design Icons (https://github.com/ant-design/ant-design-icons, via @iconify-json/ant-design), MIT License, Copyright (c) Ant UED: the DingTalk (钉钉) mark, scaled from its 1024 grid to 24.

The marks themselves are trademarks of their owners and are shown only to name the service the user pays for; they imply no endorsement. Icons the user uploads stay in the local database and are never part of the repository.

No source files from any of these projects are bundled. The Geist and Inter font names appear in the font stack but the fonts are not bundled; macOS system fonts are used when they are not installed.

Calends, AutoAnimate, Magic UI, Lucide Animated, Lobe Icons and Ant Design Icons are used under the MIT License:

> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
