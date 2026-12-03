# Frequently Asked Questions {#faq-top}

Common questions about using Salted Fish Translator.

## Why is translating Chapter 1 or using Gemini Flash slow? {#faq-translation-speed}

Two settings strongly affect how long a chapter takes to translate:

1. **Translation mode (Fast vs. Deep):**
   - **Fast (Direct — recommended, default)** sends the chapter straight to translation and finishes as soon as all paragraphs are returned, while still injecting your existing glossary, characters, and memories (read-only).
   - **Deep (Planning & auto-glossary)** runs a multi-turn agent that pauses in a **Planning** phase to look up context and create character/terminology/memory entries before translating, followed by a **Review** pass. On **Chapter 1** of a brand-new book (when no characters or terms exist yet), Deep mode can spend several minutes cataloging the cast before paragraph 1 appears. You can switch between Fast and Deep anytime under **Settings → General → Translation mode**.

2. **Gemini Flash thinking level:**
   - Newer **Gemini Flash** models (such as `gemini-2.5-flash` and `gemini-3-flash`) enable extended internal reasoning by default when **Thinking level** is left on *Default (follow model)*.
   - For faster chapter translation, open **AI Models**, edit your Gemini Flash model, and set **Thinking level** to **Low** or **Off / lowest**. Fast mode also automatically lowers unset/default Gemini Flash thinking to **Low**.

## Where are my novels, translations, and API keys stored? {#faq-storage-sync}

- By default, your books, chapters, glossaries, and API keys are stored locally in your browser (IndexedDB).
- Sign in to a **Salted Fish** account to enable **Cloud Sync** across devices, or expand **Bring your own backup (GitHub Gist)** under **Settings → Cloud sync & storage** if you prefer syncing to a private GitHub Gist.
- You can export a full JSON backup anytime under **Settings → Import / export**.

## How do I report a bug or request a new novel site? {#faq-feedback}

Use the **Report an issue** link in the sidebar or under **Settings → About**. It opens the Salted Fish Translator issue tracker with your app version and browser environment pre-filled so we can investigate quickly.
