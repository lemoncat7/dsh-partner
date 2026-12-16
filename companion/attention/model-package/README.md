# 同伴 · 中文语义模型

这是 DSH「同伴」插件用于本地分析 QQ 群聊的可选数据包。插件使用它将中文短句编码成 512 维向量，辅助判断话题关联。是否接话由插件和对话模型决定。

包根目录下的 `model.onnx` 是量化后的 BGE 中文模型，`tokenizer.json` 是配套分词器。两个文件合计约 24.45 MB。包内没有安装脚本、推理运行库、分类器权重、训练样本或聊天记录。

## 来源与校验

原模型为 [BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5)。本包采用 [Xenova 转换的 ONNX 版本](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781)，将 `onnx/model_quantized.onnx` 重命名为 `model.onnx`。两个文件的内容均保持原样。

`model-manifest.json` 记录了上游提交、原始路径、字节数和 SHA-256。可以在包根目录运行以下命令并与清单核对。

```sh
sha256sum model.onnx tokenizer.json
```

## 授权

原模型采用 MIT 许可，分词器包含 Google 中文 BERT 的 WordPiece 词表。授权文本见 `LICENSE` 和 `LICENSE-APACHE-2.0`，来源说明见 `NOTICE`。
