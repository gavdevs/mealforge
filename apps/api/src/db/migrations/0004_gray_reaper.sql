CREATE TABLE `kroger_account` (
	`id` integer PRIMARY KEY NOT NULL,
	`access_token` text NOT NULL,
	`refresh_token` text NOT NULL,
	`key_version` integer DEFAULT 1 NOT NULL,
	`expires_at` integer NOT NULL,
	`scope` text NOT NULL,
	`linked_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `kroger_cart_pushes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`plan_id` integer NOT NULL,
	`upc` text NOT NULL,
	`quantity` integer NOT NULL,
	`product_name` text NOT NULL,
	`price_at_push` real,
	`modality` text NOT NULL,
	`pushed_at` integer NOT NULL,
	FOREIGN KEY (`plan_id`) REFERENCES `meal_plans`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `kroger_line_matches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`plan_id` integer NOT NULL,
	`grocery_item_id` integer,
	`upc` text,
	`product_name` text,
	`size_text` text,
	`price_regular` real,
	`price_promo` real,
	`packs` integer,
	`line_cost` real,
	`confidence` text NOT NULL,
	`choices_json` text,
	`ingredient_summary` text,
	`clean_score` integer,
	`matched_at` integer NOT NULL,
	FOREIGN KEY (`plan_id`) REFERENCES `meal_plans`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`grocery_item_id`) REFERENCES `grocery_items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `kroger_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`location_id` text NOT NULL,
	`chain` text NOT NULL,
	`store_name` text NOT NULL,
	`modality` text DEFAULT 'PICKUP' NOT NULL,
	`updated_at` integer NOT NULL
);
