# PDF 悬停对照翻译

[English](README.md)

在 Obsidian 内置 PDF 阅读器中，把鼠标停在一个段落上，就能同时查看原文和译文。支持小浮窗、分栏和独立窗口，也可以划选 PDF 文字进行标注或添加笔记。

需要 **Obsidian 桌面版 1.11.4 或更新版本**。悬停翻译需要 PDF 有可选中的文字层。纯图片扫描件需要先通过 OCR 添加文字层。

## 安装

**通过 GitHub 安装。** 打开本仓库的 **Releases** 页面，从同一版本下载 `main.js`、`manifest.json` 和 `styles.css`。在 Obsidian 中打开**设置 → 第三方插件**，按需开启第三方插件功能，再点击**已安装插件**旁的文件夹图标。在打开的目录里新建 `pdf-hover-translator` 文件夹，把三个文件直接放进去。默认路径为 `<库目录>/.obsidian/plugins/pdf-hover-translator/`。重新加载库，然后启用 **PDF Hover Translator**。 [Obsidian 第三方插件指南](https://obsidian.md/help/Extending+Obsidian/Community+plugins)

**通过 Obsidian 社区目录安装。** 插件上架后，打开**设置 → 第三方插件 → 浏览**，搜索 **PDF Hover Translator**，点击**安装**并**启用**。

## 阅读和标注 PDF

1. 使用翻译功能时，请另行安装并启用 **LLM Translator**。在它的设置中选择翻译服务、目标语言，并按需选择模型。使用本地模型时，先启动 Ollama，再选择已安装的模型。使用 OpenAI 兼容服务时，在 LLM Translator 中填写接口地址及所需密钥。 [LLM Translator 官方页面及配置说明](https://community.obsidian.md/plugins/llm-translator)
2. 打开 PDF，在 PDF 工具栏开启**悬停翻译**，将鼠标停在段落上。用**显示原文**切换原文的显示。浮窗里的**固定**可在移开鼠标后保留窗口，**锁定本段**可保留当前段落，**主窗口**和**独立窗**用于切换分栏或单独的窗口。独立窗口支持时，可用**置顶**让它保持在其他窗口前面。
3. 标注前可在 PDF 工具栏选择样式和颜色，再划选文字。选区工具栏可以添加高亮、下划线、波浪线或删除线，写笔记或删除重叠的标注。标注功能可以独立使用。保存、编辑或删除 PDF 标注会修改库里的 PDF 文件，译文贴纸也会写入 PDF。需要保留原始文件时，请在副本上操作。

## 网络、数据和费用

- **悬停可能触发请求。** 首次安装时，悬停翻译默认关闭。开启后，PDF 悬停对照翻译会把鼠标指向的段落文字及源语言、目标语言设置交给 Obsidian 中的 LLM Translator。LLM Translator 按其配置向翻译服务发出请求，请求还可能包含已配置的模型或提示词。
- **本地与远程服务。** 如果 Ollama 和模型都在本机，并使用 `http://localhost:11434` 等回环地址，翻译可在本机完成。选择 Google 翻译、Bing 翻译或接入远程服务器时，段落文字会发送给所选服务。远程服务可能要求账号、API 密钥或按用量收费。服务和密钥在 LLM Translator 中配置。 [支持的翻译服务](https://community.obsidian.md/plugins/llm-translator)
- 插件设置由 Obsidian 保存在库内。分享安装包时，请使用发布的三个安装文件。分享已标注的 PDF 时，保存在文件里的笔记和译文贴纸也会随文件分享。

## 常见问题

- **悬停时没反应。** 确认 PDF 文字可以选中，并检查工具栏是否开启了**悬停翻译**。浮窗锁定时，再点一次**锁定本段**即可恢复随鼠标切换。
- **提示请先开启 LLM Translator。** 在同一个库中启用 LLM Translator。本插件调用的是 LLM Translator 的内部接口，该接口可能随版本变化。当前集成以 0.5.5 版为参照。 [LLM Translator 0.5.5](https://github.com/KimFischer99/Obsidian-LLM-Translator/releases/tag/0.5.5)
- **翻译报错或超时。** 先在 LLM Translator 中测试已选服务。本地服务请检查模型是否运行，远程服务请检查接口地址、模型和密钥。若出现两个翻译浮窗，可在 LLM Translator 中关闭它自己的划词弹窗。
- **PDF 已加密。** 要保存批注改动，请使用你有权编辑的未加密副本。

## 构建与测试

在仓库根目录使用 Node.js 运行下列命令，无需安装 npm 依赖。

```sh
node scripts/build.cjs
node --test tests/release-smoke.test.cjs
```

构建会在 `dist/` 生成三个安装文件。测试用合成 PDF 验证标注操作，并用模拟翻译服务验证翻译调用。

本插件使用 [MIT 许可证](LICENSE)。安装包包含 pdf-lib 及其依赖。 [第三方许可声明](THIRD-PARTY-NOTICES)
