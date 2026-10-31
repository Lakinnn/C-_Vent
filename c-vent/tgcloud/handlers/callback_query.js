import { api, db } from 'sdk';
import { eq, and } from 'sdk/db';
import { user_sessions, submissions, anonymous_replies } from '../schema.js';
import { GROUP_ID, GROUP_USERNAME, BOT_USERNAME, CATEGORY_NAMES, isAdmin, escapeError } from '../lib/config.js';
import { publishConfession, publishAnonymousReply } from '../lib/publishing.js';

const now = () => new Date();

function groupMessageLink(messageId) {
  if (GROUP_USERNAME) return `https://t.me/${GROUP_USERNAME}/${messageId}`;
  const internalId = String(GROUP_ID).replace(/^-100/, '');
  return `https://t.me/c/${internalId}/${messageId}`;
}

async function handleCategory(query) {
  const userId = Number(query.from.id);
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  if (query.message?.chat?.type !== 'private') return;
  const action = query.data.slice(4);
  const session = await db.select().from(user_sessions).where(eq(user_sessions.user_id, userId)).get();
  if (!session || session.state !== 'selecting_category') {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'This category menu has expired. Start again with /confess.' });
    return;
  }
  if (action === 'cancel') {
    await db.delete(user_sessions).where(eq(user_sessions.user_id, userId)).run();
    await api.editMessageText({ chat_id: chatId, message_id: messageId, text: 'No problem — draft cancelled. Use /confess whenever you’re ready.' });
    await api.answerCallbackQuery({ callback_query_id: query.id });
    return;
  }
  if (!['education', 'roast', 'other'].includes(action)) {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'That category is not available.' });
    return;
  }
  const label = CATEGORY_NAMES[action];
  await db.update(user_sessions).set({ state: 'awaiting_confession', categories: [action], target_submission_id: null, updated_at: now() })
    .where(eq(user_sessions.user_id, userId)).run();
  await api.editMessageText({ chat_id: chatId, message_id: messageId,
    text: `Great — ${label} selected.\n\nNow send your text, photo, voice note, or audio file. Add a caption if you like. Use /cancel if you change your mind.` });
  await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Category selected!' });
}

async function handleModeratorAction(query, kind) {
  const userId = Number(query.from.id);
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  if (!isAdmin(userId)) {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'This action is for moderators only.', show_alert: true });
    return;
  }
  const [, action, idText] = query.data.split(':');
  const id = Number(idText);
  const table = kind === 'mod' ? submissions : anonymous_replies;
  const item = await db.select().from(table).where(eq(table.id, id)).get();
  if (!item || item.status !== 'pending') {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'This item has already been handled.' });
    return;
  }

  if (action === 'reject') {
    const changed = await db.update(table).set({ status: 'rejected' })
      .where(and(eq(table.id, id), eq(table.status, 'pending'))).returning().run();
    if (!changed?.length) {
      await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Another moderator is handling this one.' });
      return;
    }
    await api.editMessageReplyMarkup({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Rejected. It won’t be published.' });
    return;
  }

  if (action !== 'approve') {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Unknown moderation action.' });
    return;
  }

  const claimedRows = await db.update(table).set({ status: 'publishing' })
    .where(and(eq(table.id, id), eq(table.status, 'pending'))).returning().run();
  const claimed = Array.isArray(claimedRows) ? claimedRows[0] : claimedRows;
  if (!claimed) {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Another moderator is handling this one.' });
    return;
  }

  try {
    if (kind === 'mod') {
      await publishConfession(claimed);
    } else {
      const parent = await db.select().from(submissions).where(eq(submissions.id, claimed.submission_id)).get();
      if (!parent || parent.status !== 'approved' || !parent.published_message_id) {
        await db.update(anonymous_replies).set({ status: 'rejected' }).where(eq(anonymous_replies.id, id)).run();
        await api.answerCallbackQuery({ callback_query_id: query.id, text: 'The original post is no longer available. Reply not published.' });
        return;
      }
      await publishAnonymousReply(claimed, parent);
    }
    await api.editMessageReplyMarkup({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Approved and published anonymously.' });
  } catch (publishError) {
console.error(
  `${kind} publish failed:`,
  publishError?.stack ?? String(publishError)
);
    // Keep the item in 'publishing' to avoid accidental duplicate public posts
    // if Telegram accepted the send but a later database write failed.
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Publishing needs moderator attention. Check the group before retrying.', show_alert: true });
  }
}

export default async function (query) {
  const data = query?.data || '';
  try {
    if (data.startsWith('cat:')) {
      await handleCategory(query);
      return;
    }
    if (data.startsWith('mod:')) {
      await handleModeratorAction(query, 'mod');
      return;
    }
    if (data.startsWith('reply:')) {
      await handleModeratorAction(query, 'reply');
      return;
    }
    await api.answerCallbackQuery({ callback_query_id: query.id });
  } catch (error) {
    console.error('Callback handler failed:', escapeError(error));
    try { await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Something went wrong. Please try again.', show_alert: true }); } catch {}
  }
}
