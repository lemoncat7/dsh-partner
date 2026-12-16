# Anima Brain

This plugin integrates the original [Anima Brain](https://github.com/spearsheep/anima-brain) Python SDK (`companion-engine`). The integration baseline is [version 0.6.0, commit 54b915b58624151495ed2be2043df6dbe1dafdaa](https://github.com/spearsheep/anima-brain/tree/54b915b58624151495ed2be2043df6dbe1dafdaa). The plugin ships the DSH adapter and manual update utility. The platform runtime contains the SDK source, a standalone CPython subset and Python dependencies. It is supplied as an optional npm dependency or under `runtime/` in an offline plugin archive. An administrator may also supply a local installation.

Each installed SDK revision retains the upstream `LICENSE` and `THIRD_PARTY_NOTICES.md` under `versions/<commit>/`. See those files for the terms applicable to that revision, including notices for dependencies bundled in upstream assets. A manual update may change the active SDK revision independently of the platform runtime.

## Linux x64 glibc runtime

The following component list applies to `@lemoncat7/dsh-companions-runtime-linux-x64-gnu@0.6.0-1`. Other platforms have not been verified. Paths are relative to the runtime root. Each component retains its own license.

- The [CPython 3.11.16](https://www.python.org/) subset comes from an [Astral python-build-standalone](https://github.com/astral-sh/python-build-standalone) distribution managed by uv. See `python/lib/python3.11/LICENSE.txt` and `python/NOTICE.txt`. The runtime omits development files, optional modules and local installation paths. It retains the time zone search path in place of the full build configuration.
- Python package metadata and licenses are under `deps/<distribution>-<version>.dist-info/`. The runtime includes selected modules, the native Pydantic Core extension, the [Certifi](https://github.com/certifi/python-certifi) CA bundle and UTC data from [tzdata](https://github.com/python/tzdata).

| Packages | License |
| --- | --- |
| annotated-types 0.8.0, anyio 4.16.0, h11 0.16.0, pydantic 2.14.4, pydantic-core 2.50.5, typing-inspection 0.4.5 | MIT |
| httpcore 1.0.9, httpx 0.29.0, idna 3.22 | BSD-3-Clause |
| certifi 2026.11.20 | MPL-2.0 |
| typing-extensions 4.16.0 | PSF-2.0 |
| tzdata 2026.6 | Apache-2.0 |

## Anima Brain source license

The local emotion model in `src/emotion.ts` adapts character mood decay, bounded relationship changes and habituation from [Anima Brain's emotion.py](https://github.com/spearsheep/anima-brain/blob/54b915b58624151495ed2be2043df6dbe1dafdaa/src/companion_engine/emotion.py). The Chinese signals, migrated score and DSH integration are specific to this plugin. The following [original license](https://github.com/spearsheep/anima-brain/blob/54b915b58624151495ed2be2043df6dbe1dafdaa/LICENSE) applies to the upstream material.

MIT License

Copyright (c) 2026 Anima Brain contributors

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

## qrcode.react 4.2.0

ISC License

Copyright (c) 2015, Paul O’Shannessy

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.

This product bundles QR Code Generator, which is available under a
"MIT" license. For details, see src/third-party/qrcodegen.

QR Code generator library (TypeScript)
Copyright (c) Project Nayuki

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

## Optional local QQ group inference

The separately distributed `@lemoncat7/dsh-companions-bge-small-zh@1.0.0` contains the quantized ONNX model and tokenizer from [Xenova/bge-small-zh-v1.5](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781), based on [BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5). Its package includes the MIT license and an Apache-2.0 notice and license for the Chinese BERT vocabulary. The optional inference runtime uses `onnxruntime-node@1.31.1` and `@huggingface/tokenizers@0.2.0`. Each npm dependency retains its own notices and license.
