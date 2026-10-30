import { api, db } from 'sdk';
import { eq, and, sql } from 'sdk/db';
import { user_sessions, submissions, anonymous_replies, public_sequences } from '../schema.js';
import { GROUP_ID, GROUP_USERNAME, BOT_USERNAME, CATEGORY_NAMES, isAdmin, escapeError } from '../lib/config.js';

const now = () => new Date();

function groupMessageLink(messageId) {
  if (GROUP_USERNAME) return `https://t.me/${GROUP_USERNAME}/${messageId}`;
  const internalId = String(GROUP_ID).replace(/^-100/, '');
  return `https://t.me/c/${internalId}/${messageId}`;
}

async function nextPublicNumber() {
  const existing = await db.select().from(submissions).all();
  const highestUsed = existing.reduce((max, row) => Math.max(max, Number(row.public_number || 0)), 0);
  await db.insert(public_sequences).values({ id: 1, value: highestUsed })
    .onConflictDoNothing({ target: public_sequences.id }).run();
  // Atomic increment prevents two moderators approving separate posts at once
  // from receiving the same public number.
  const updated = await db.get(sql`UPDATE public_sequences
    SET value = CASE WHEN value < ${highestUsed} THEN ${highestUsed} ELSE value END + 1
    WHERE id = 1 RETURNING value`);
  if (!updated?.value) throw new Error('Could not allocate a public post number');
  return Number(updated.value);
}

function publicKeyboard(number, messageId) {
  const replyUrl = `https://t.me/${BOT_USERNAME}?start=reply_${number}`;
  return { inline_keyboard: [[
    { text: '↩️ Reply', url: replyUrl },
    { text: '💬 View Replies', url: groupMessageLink(messageId) },
  ]] };
}

async function publishConfession(submission) {
  const number = await nextPublicNumber();
  const category = (submission.categories || []).map(key => CATEGORY_NAMES[key] || key).join(', ') || '💭 Other';
  const content = String(submission.content || '');
  const text = `C VENT · ANONYMOUS\n#${number}\n${category}\n\n${content}`;
  const mediaType = submission.media_type || (submission.photo_file_id ? 'photo' : null);
  const mediaId = submission.media_file_id || submission.photo_file_id;
  let sent;
  if (mediaType === 'photo' && mediaId) {
    sent = await api.sendPhoto({ chat_id: GROUP_ID, photo: mediaId, caption: text.slice(0, 950) });
  } else if (mediaType === 'voice' && mediaId) {
    sent = await api.sendVoice({ chat_id: GROUP_ID, voice: mediaId, caption: text.slice(0, 950) });
  } else if (mediaType === 'audio' && mediaId) {
    sent = await api.sendAudio({ chat_id: GROUP_ID, audio: mediaId, caption: text.slice(0, 950) });
  } else if (mediaType === 'document_audio' && mediaId) {
    sent = await api.sendDocument({ chat_id: GROUP_ID, document: mediaId, caption: text.slice(0, 950) });
  } else {
    sent = await api.sendMessage({ chat_id: GROUP_ID, text });
  }
  // Persist the Telegram message ID before adding buttons. If the button edit
  // fails, the post is still recorded as published and won't be duplicated.
  await db.update(submissions).set({
    status: 'approved',
    public_number: number,
    published_message_id: sent.message_id,
    published_chat_id: String(GROUP_ID),
  }).where(eq(submissions.id, submission.id)).run();
  try {
    await api.editMessageReplyMarkup({
      chat_id: GROUP_ID,
      message_id: sent.message_id,
      reply_markup: publicKeyboard(number, sent.message_id),
    });
  } catch (buttonError) {
    console.error('Public post was published but its buttons could not be attached:', escapeError(buttonError));
  }
}

async function publishAnonymousReply(reply, parent) {
  const number = Number(parent.public_number);
  const content = String(reply.content || '');
  const text = `C VENT · ANONYMOUS REPLY TO #${number}\n\n${content || '[Anonymous media reply]'}`;
  const common = {
    chat_id: parent.published_chat_id || GROUP_ID,
    reply_parameters: { message_id: parent.published_message_id, allow_sending_without_reply: true },
  };
  let sent;
  if (reply.media_type === 'photo' && reply.media_file_id) {
    sent = await api.sendPhoto({ ...common, photo: reply.media_file_id, caption: text.slice(0, 950) });
  } else if (reply.media_type === 'voice' && reply.media_file_id) {
    sent = await api.sendVoice({ ...common, voice: reply.media_file_id, caption: text.slice(0, 950) });
  } else if (reply.media_type === 'audio' && reply.media_file_id) {
    sent = await api.sendAudio({ ...common, audio: reply.media_file_id, caption: text.slice(0, 950) });
  } else if (reply.media_type === 'document_audio' && reply.media_file_id) {
    sent = await api.sendDocument({ ...common, document: reply.media_file_id, caption: text.slice(0, 950) });
  } else {
    sent = await api.sendMessage({ ...common, text });
  }
  await db.update(anonymous_replies).set({
    status: 'approved',
    published_message_id: sent.message_id,
    published_chat_id: String(parent.published_chat_id || GROUP_ID),
  }).where(eq(anonymous_replies.id, reply.id)).run();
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
