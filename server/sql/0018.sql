INSERT OR IGNORE INTO `ad_slots` (`slot`, `enabled`, `mode`, `max_count`, `min_gap`) VALUES
  ('article_toc_1', 1, 'weighted', 1, 3),
  ('article_toc_2', 1, 'weighted', 1, 3);
--> statement-breakpoint
UPDATE `info` SET `value` = '18' WHERE `key` = 'migration_version';
