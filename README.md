# PDF Hover Translator

[简体中文](README.zh-CN.md)

Hover over a paragraph in Obsidian's built-in PDF reader to see the source and translation together. Read in a floating card, a split pane, or a separate window. You can also mark up selectable PDF text and add notes.

Requires **Obsidian Desktop 1.11.4 or later**. Hover translation works with PDFs that have a selectable text layer. For image-only scans, add a text layer with OCR first.

## Install

**From GitHub.** Open this repository's **Releases** page and download `main.js`, `manifest.json`, and `styles.css` from the same release. In Obsidian, open **Settings → Community plugins**, turn on community plugins if needed, and use the folder icon next to **Installed plugins**. Create a `pdf-hover-translator` folder there and put the three files directly inside it. The default location is `<vault>/.obsidian/plugins/pdf-hover-translator/`. Reload the vault and enable **PDF Hover Translator**. [Obsidian's community plugin guide](https://obsidian.md/help/Extending+Obsidian/Community+plugins)

**From the Obsidian directory.** Once the listing is available, go to **Settings → Community plugins → Browse**, search for **PDF Hover Translator**, then select **Install** and **Enable**.

## Read and annotate a PDF

1. For translation, separately install and enable **LLM Translator**. In its settings, choose the provider, model when applicable, and target language. For a local model, start Ollama and select an installed model. For an OpenAI-compatible service, enter the endpoint and any key it requires in LLM Translator. [LLM Translator's official listing and setup guide](https://community.obsidian.md/plugins/llm-translator)
2. Open a PDF. Turn on **悬停翻译** (Hover translation) in the PDF toolbar, then pause the pointer over a paragraph. Use **显示原文** (Show original) to toggle the source text. In the card, **固定** keeps it open, **锁定本段** keeps the current paragraph, and **主窗口** or **独立窗** opens the translation in a split pane or separate window. When the separate window supports it, **置顶** keeps it above other windows.
3. To annotate, choose a style and color in the PDF toolbar and select text on the page. The selection toolbar lets you add a highlight, underline, wavy underline or strikeout, write a note, or delete overlapping marks. Annotations work independently of translation. Saving or removing PDF annotations, including translation stickers, changes the PDF file in your vault. Use a copy when you need to preserve the original file.

## Network, data, and costs

- **Hovering can send a request.** Hover translation is off on a new installation. After you turn it on, PDF Hover Translator gives the hovered paragraph and the source and target language settings to the LLM Translator plugin in Obsidian. LLM Translator sends the translation request to the service you configured. The request can also include the configured model or prompt.
- **Local and remote services.** Ollama running on your device with a local model and a loopback endpoint such as `http://localhost:11434` can translate on that device. Google Translate, Bing Translate, or an endpoint configured to use a remote server receives the text on that service. Remote services may require an account or API key and may charge for usage. Provider settings and credentials belong in LLM Translator. [Supported providers](https://community.obsidian.md/plugins/llm-translator)
- Obsidian stores plugin settings in the vault. When sharing an installation package, use the three release assets. Share an annotated PDF only if you intend to share the notes or translation stickers saved inside it.

## Troubleshooting

- **Nothing appears on hover.** Check that you can select the PDF text and that **悬停翻译** is on. If the card is locked, click **锁定本段** again to resume following the pointer.
- **A message asks you to enable LLM Translator.** Enable it in the same vault. The integration uses LLM Translator's internal API, which may change between versions. Version 0.5.5 is the reference version for this integration. [LLM Translator 0.5.5](https://github.com/KimFischer99/Obsidian-LLM-Translator/releases/tag/0.5.5)
- **The card shows a translation error or timeout.** Test the configured provider in LLM Translator. Check that a local model is running or that the remote endpoint, model, and credentials are correct. If you see two translation popups, you can turn off LLM Translator's own selection popup in its settings.
- **A PDF is encrypted.** Use an unencrypted copy that you are authorized to edit to save changes to annotations.

## Build and test

Run the following from the repository root with Node.js. No npm dependencies are required.

```sh
node scripts/build.cjs
node --test tests/release-smoke.test.cjs
```

The build writes the three installable assets to `dist/`. The smoke tests exercise PDF annotation changes on a synthetic PDF and translation with a stub provider.

Released under the [MIT License](LICENSE). The bundle includes pdf-lib and its dependencies. [Third-party notices](THIRD-PARTY-NOTICES)
