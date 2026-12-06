# Frequently Asked Questions {#faq-top}

Common questions about using Salted Fish Translator.

## How do Managed AI credits compare to Bring Your Own Key (BYOK)? {#faq-managed-vs-byok}

Salted Fish Translator supports both **Managed AI Credits** (zero API setup) and **Bring Your Own Key (BYOK)** — and you can switch or mix them anytime under **AI Models**:

- **Starter trial** — Eligible signups receive **100 starter credits**. In **AI models**, the Managed AI catalog shows which models accept starter credits. The number of chapters you can translate depends on their length and the model you choose.
- **BYOK (always free):** Connect your own OpenAI, Google Gemini, Anthropic, DeepSeek, or custom OpenAI-compatible API key. BYOK keys stay on your device's IndexedDB and are never uploaded to Salted Fish Cloud Sync.

## What plans and non-expiring top-up packs are available? {#faq-plans-topups}

Visit **Billing & Credits** (`/billing`) to manage subscriptions or one-time credit packs:

- **Free:** $0 — 100 free starter credits, pay-as-you-go top-ups, 50 MiB private cloud sync, and unlimited BYOK.
- **Reader ($9.99 / month):** **6,000 monthly credits** (~400 chapters in Fast Mode), **250 MiB** private cloud sync, and access to both Fast & Deep Mode models.
- **Pro ($19.99 / month):** **13,000 monthly credits** (~860 chapters in Fast Mode), **1 GiB** private cloud sync, and full model access.
- **Non-Expiring Top-Up Packs:** **$5 (3,200 credits)**, **$15 (10,000 credits, +4% bonus)**, and **$30 (21,000 credits, +9% bonus)**. Top-up credits **never expire** and are only spent after your monthly subscription credits run out.

## How do Referral Rewards work? {#faq-referrals}

Copy your personal invite link from **Billing & Credits** (`/billing`):

- When a friend signs up through your link and makes their first paid **Reader or Pro subscription** or **single top-up of $15 or more**, both of you earn **non-expiring top-up credits**: **+1,500 credits** for you and **+750 credits** for your friend.
- Rewards vest automatically after a **14-day vesting period** once the payment settles without refund or dispute.

## How does Managed AI handle several readers at once? {#faq-managed-queue}

Managed AI gives each reader a turn. Up to 64 Managed requests can run across the site at once, with two per reader by default. More readers can wait for a turn. Each model call in a whole-book translation gets its own turn. Credits are reserved when a request starts. If the queue is full or a model is busy, try again shortly. BYOK uses your own provider and its limits.

## How can I start reading a long web novel sooner? {#faq-large-web-import}

At book creation, **Start with 10 chapters** downloads the first ten selected chapters in source order. Open **Check for updates** in the book to download more. Choose **Download** with the full count to save the entire selection. The scraper spaces requests to each website, and each uncached chapter normally needs its own request.

## Why is translating Chapter 1 or using Gemini Flash slow? {#faq-translation-speed}

Two settings strongly affect how long a chapter takes to translate:

1. **Translation mode (Fast vs. Deep):**
   - **Fast (Direct — recommended, default)** sends the chapter straight to translation and finishes as soon as all paragraphs are returned, while still injecting your existing glossary, characters, and memories (read-only).
   - **Deep (Planning & auto-glossary)** runs a multi-turn agent that pauses in a **Planning** phase to look up context and create character/terminology/memory entries before translating, followed by a **Review** pass. On **Chapter 1** of a brand-new book (when no characters or terms exist yet), Deep mode can spend several minutes cataloging the cast before paragraph 1 appears. You can switch between Fast and Deep anytime under **Settings → General → Translation mode**.

2. **Gemini Flash thinking level:**
   - Newer **Gemini Flash** models (such as `gemini-2.5-flash` and `gemini-3-flash`) enable extended internal reasoning by default when **Thinking level** is left on _Default (follow model)_.
   - For faster chapter translation, open **AI Models**, edit your Gemini Flash model, and set **Thinking level** to **Low** or **Off / lowest**. Fast mode also automatically lowers unset/default Gemini Flash thinking to **Low**.

## Where are my novels, translations, and API keys stored? {#faq-storage-sync}

- By default, your books, chapters, glossaries, and API keys are stored locally in your browser (IndexedDB).
- Sign in to a **Salted Fish** account to enable **Cloud Sync** across devices, or expand **Bring your own backup (GitHub Gist)** under **Settings → Cloud sync & storage** if you prefer syncing to a private GitHub Gist.
- You can export a full JSON backup anytime under **Settings → Import / export**.

## How do I report a bug or request a new novel site? {#faq-feedback}

Use the **Report an issue** link in the sidebar or under **Settings → About**. It opens the Salted Fish Translator issue tracker with your app version and browser environment pre-filled so we can investigate quickly.
