INSERT OR IGNORE INTO `ad_slots` (`slot`, `enabled`, `mode`, `max_count`, `min_gap`) VALUES
  ('left_tools', 1, 'weighted', 1, 3);
--> statement-breakpoint
UPDATE `info` SET `value` = '19' WHERE `key` = 'migration_version';
