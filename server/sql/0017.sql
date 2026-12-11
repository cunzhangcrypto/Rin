ALTER TABLE `feeds` ADD COLUMN `featured` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
INSERT OR IGNORE INTO `ad_slots` (`slot`, `enabled`, `mode`, `max_count`, `min_gap`) VALUES
  ('left_bottom', 1, 'weighted', 1, 3);
--> statement-breakpoint
UPDATE `info` SET `value` = '17' WHERE `key` = 'migration_version';
