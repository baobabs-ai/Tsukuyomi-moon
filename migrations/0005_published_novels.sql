-- Wave 2 PR 2.4: Track admin-published novels & incremental chapter publishes to saltstories.
CREATE TABLE IF NOT EXISTS published_novels (
  book_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  repo TEXT NOT NULL DEFAULT 'baobabs-ai/saltstories',
  cover_path TEXT,
  last_pr_number INTEGER,
  last_pr_url TEXT,
  published_chapter_ids_json TEXT NOT NULL DEFAULT '[]',
  last_published_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_published_novels_slug ON published_novels(slug);
