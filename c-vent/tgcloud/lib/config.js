// Keep this list limited to trusted moderators who have privately sent /myid
// and have opened the bot at least once (pressed Start).
export const ADMIN_IDS = [6545688842];

export const GROUP_ID = '-1003069204438'; // Replace with the real Section C group ID before launch.y
export const C_VENT_TOPIC_ID = 2319;
export const GROUP_USERNAME = ''; // Optional, without @. Leave blank for private groups.
export const BOT_USERNAME = 'AASTU_C_Vent_Bot'; // Without @; used for anonymous Reply deep links.

export const CATEGORY_NAMES = {
  education: '🎓 Education',
  roast: '🔥 Roast',
  other: '💭 Other',
};
export const CATEGORY_LIST = [
  ['education', '🎓 Education'],
  ['roast', '🔥 Roast'],
  ['other', '💭 Other'],
];

export const RATE_WINDOW_SECONDS = 60;
export const RATE_LIMIT_COUNT = 10; // The 11th submission attempt in 60 sec is blocked for 30 sec.
export const RATE_BLOCK_SECONDS = 30;
export const RATE_METADATA_TTL_SECONDS = 24 * 60 * 60;
export const SESSION_TTL_SECONDS = 30 * 60;
export const MAX_TEXT_LENGTH = 3000;
export const MAX_CAPTION_LENGTH = 800;

// Add only terms agreed by the section. Matches merely flag for human review.
// They never automatically approve, reject, or publish anything.
export const FLAG_TERMS = [];

export function isAdmin(userId) {
  return ADMIN_IDS.includes(Number(userId));
}
export function escapeError(error) {
  return error?.description || error?.message || String(error);
}
