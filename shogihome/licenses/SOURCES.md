# Supplemental distribution license sources

- `web/material-icons-LICENSE.txt`: [Material Icons Apache 2.0 license][material-icons].
- `web/protobuf-es-*.txt`: the upstream [Apache 2.0 license][protobuf-es] and the BSD-3-Clause notice from the header of [varint.ts][varint], taken from v2.17.0.
- `web/parse-bmfont-ascii-LICENSE.txt`: the [MIT license][parse-bmfont-ascii] at the commit recorded in the 1.0.6 npm publication.
- `onnxruntime/1.31.1/`: `LICENSE` and `ThirdPartyNotices.txt` from Microsoft's [ONNX Runtime 1.31.1 release package][onnxruntime]. The notices cover components in the native runtime, including WebAssembly dependencies. The npm packages omit these files.
- `tauri-plugins/`: the unchanged MIT and Apache 2.0 texts from the [dialog 2.8.4][tauri-dialog] and [opener 2.7.3][tauri-opener] tags. Their npm packages contain `LICENSE.spdx` but omit these texts.
- `webview2-loader-LICENSE.txt`: the [Microsoft WebView2 SDK 1.0.3800.47 license][webview2-loader] for `WebView2LoaderStatic.lib`, bundled by `webview2-com-sys` 0.39.1 and linked into the Windows launcher.

[material-icons]: https://github.com/google/material-design-icons/blob/68e015dbbb6b730b5fe4934e8507cd5a465c8a3d/LICENSE
[protobuf-es]: https://github.com/bufbuild/protobuf-es/blob/v2.17.0/LICENSE
[varint]: https://github.com/bufbuild/protobuf-es/blob/v2.17.0/packages/protobuf/src/wire/varint.ts
[onnxruntime]: https://www.nuget.org/packages/Microsoft.ML.OnnxRuntime/1.31.1
[parse-bmfont-ascii]: https://github.com/mattdesl/parse-bmfont-ascii/blob/5f22b037ae7460f629dd681db23cd9b543a76b06/LICENSE.md
[tauri-dialog]: https://github.com/tauri-apps/plugins-workspace/tree/dialog-v2.8.4
[tauri-opener]: https://github.com/tauri-apps/plugins-workspace/tree/opener-v2.7.3
[webview2-loader]: https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47/License
