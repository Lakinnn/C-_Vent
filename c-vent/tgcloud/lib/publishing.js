import { api, db } from 'sdk';
import { eq, sql } from 'sdk/db';
import { submissions, anonymous_replies, public_sequences } from '../schema.js';
import {
  GROUP_ID,
  C_VENT_TOPIC_ID,
  GROUP_USERNAME,
  BOT_USERNAME,
  CATEGORY_NAMES,
  escapeError,
} from './config.js';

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
  // UPDATE ... RETURNING is a write query. In Telegram Serverless raw SQL,
  // writes must use db.run(); db.get() is for reading one row (SELECT).
  const result = await db.run(sql`UPDATE public_sequences
    SET value = CASE WHEN value < ${highestUsed} THEN ${highestUsed} ELSE value END + 1
    WHERE id = 1 RETURNING value`);
  const updated = result?.rows?.[0];
  if (updated?.value == null) {
    throw new Error(`Could not allocate a public post number (sequence update returned no row; rowsAffected=${result?.rowsAffected ?? 'unknown'})`);
  }
  return Number(updated.value);
}

function publicKeyboard(number, messageId) {
  return { inline_keyboard: [[
    { text: '↩️ Reply', url: `https://t.me/${BOT_USERNAME}?start=reply_${number}` },
    { text: '💬 View Replies', url: groupMessageLink(messageId) },
  ]] };
}

export async function publishConfession(submission) {
  const number = await nextPublicNumber();
  const category = (submission.categories || []).map(key => CATEGORY_NAMES[key] || key).join(', ') || '💭 Other';
  const content = String(submission.content || '');
  const text = `C VENT · ANONYMOUS\n#${number}\n${category}\n\n${content}`;
  const mediaType = submission.media_type || (submission.photo_file_id ? 'photo' : null);
  const mediaId = submission.media_file_id || submission.photo_file_id;
  let sent;
  if (mediaType === 'photo' && mediaId) {
    sent = await api.sendPhoto({
  chat_id: GROUP_ID,
  message_thread_id: C_VENT_TOPIC_ID,
  photo: mediaId,
  caption: text.slice(0, 950),
});
  } else if (mediaType === 'video' && mediaId) {
sent = await api.sendVideo({
  chat_id: GROUP_ID,
  message_thread_id: C_VENT_TOPIC_ID,
  video: mediaId,
  caption: text.slice(0, 950)
});
  } else if (mediaType === 'voice' && mediaId) {
    sent = await api.sendVoice({
  chat_id: GROUP_ID,
  message_thread_id: C_VENT_TOPIC_ID,
  voice: mediaId,
  caption: text.slice(0, 950)
});
  } else if (mediaType === 'audio' && mediaId) {
    sent = await api.sendAudio({
  chat_id: GROUP_ID,
  message_thread_id: C_VENT_TOPIC_ID,
  audio: mediaId,
  caption: text.slice(0, 950)
});
  } else if (mediaType === 'document_audio' && mediaId) {
   sent = await api.sendDocument({
  chat_id: GROUP_ID,
  message_thread_id: C_VENT_TOPIC_ID,
  document: mediaId,
  caption: text.slice(0, 950)
});
  } else {
    sent = await api.sendMessage({
  chat_id: GROUP_ID,
  message_thread_id: C_VENT_TOPIC_ID,
  text,
});
  }
  await db.update(submissions).set({
    status: 'approved', public_number: number,
    published_message_id: sent.message_id, published_chat_id: String(GROUP_ID),
  }).where(eq(submissions.id, submission.id)).run();
  try {
    await api.editMessageReplyMarkup({ chat_id: GROUP_ID, message_id: sent.message_id, reply_markup: publicKeyboard(number, sent.message_id) });
  } catch (buttonError) {
    console.error('Public post was published but its buttons could not be attached:', escapeError(buttonError));
  }
  return { number, messageId: sent.message_id };
}


export async function publishAnonymousReply(reply, parent) {
  const number = Number(parent.public_number);
  const content = String(reply.content || '');
  const text = `C VENT · ANONYMOUS REPLY TO #${number}\n\n${content || '[Anonymous media reply]'}`;
 const common = {
  chat_id: parent.published_chat_id || GROUP_ID,
  message_thread_id: C_VENT_TOPIC_ID,
  reply_parameters: {
    message_id: parent.published_message_id,
    allow_sending_without_reply: true,
  },
};
  let sent;
  if (reply.media_type === 'photo' && reply.media_file_id) {
    sent = await api.sendPhoto({ ...common, photo: reply.media_file_id, caption: text.slice(0, 950) });
  } else if (reply.media_type === 'video' && reply.media_file_id) {
    sent = await api.sendVideo({ ...common, video: reply.media_file_id, caption: text.slice(0, 950) });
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
  return sent;
}
