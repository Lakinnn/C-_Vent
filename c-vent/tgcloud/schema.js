import { table, integer, text, json } from 'sdk/db';

// Temporary workflow state only. target_submission_id is used while a person
// composes an anonymous reply and is deleted as soon as it is submitted/cancelled.
export const user_sessions = table('user_sessions', {
  user_id: integer('user_id').primaryKey(),
  state: text('state').notNull(),
  categories: json('categories'),
  target_submission_id: integer('target_submission_id'),
  updated_at: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

export const submissions = table('submissions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  categories: json('categories').notNull(),
  content: text('content'),
  photo_file_id: text('photo_file_id'), // legacy test-post compatibility
  media_type: text('media_type'),
  media_file_id: text('media_file_id'),
  status: text('status').notNull(),
  submitted_at: integer('submitted_at', { mode: 'timestamp' }).notNull(),
  public_number: integer('public_number'),
  published_message_id: integer('published_message_id'),
  published_chat_id: text('published_chat_id'),
});

// Replies deliberately contain NO Telegram sender/user ID.
export const anonymous_replies = table('anonymous_replies', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  submission_id: integer('submission_id').notNull(),
  content: text('content'),
  media_type: text('media_type'),
  media_file_id: text('media_file_id'),
  status: text('status').notNull(),
  submitted_at: integer('submitted_at', { mode: 'timestamp' }).notNull(),
  published_message_id: integer('published_message_id'),
  published_chat_id: text('published_chat_id'),
});

export const public_sequences = table('public_sequences', {
  id: integer('id').primaryKey(),
  value: integer('value').notNull(),
});

// Separate anti-spam metadata. No confession/reply ID or content is stored here.
// Old rows are cleaned up after 24 hours when the bot receives later activity.
export const user_rate_limits = table('user_rate_limits', {
  user_id: integer('user_id').primaryKey(),
  window_started_at: integer('window_started_at', { mode: 'timestamp' }).notNull(),
  message_count: integer('message_count').notNull(),
  blocked_until: integer('blocked_until', { mode: 'timestamp' }),
  updated_at: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

// Retire the previous five-minute cooldown and old report workflow.
export const submission_cooldowns = table('submission_cooldowns', {
  user_id: integer('user_id').primaryKey(),
  last_submitted_at: integer('last_submitted_at', { mode: 'timestamp' }).notNull(),
}).deprecated('Replaced by short-window anti-spam limits');

export const reports = table('reports', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  submission_id: integer('submission_id').notNull(),
  reporter_id: integer('reporter_id').notNull(),
  reason: text('reason').notNull(),
  status: text('status').notNull(),
  created_at: integer('created_at', { mode: 'timestamp' }).notNull(),
}).deprecated('Report command removed; moderation is handled by moderators');
