import { api } from 'sdk';
import { CATEGORY_NAMES, FLAG_TERMS } from './config.js';

export function moderationFlags(content, mediaType) {
  const flags = [];
  const text = String(content || '').toLowerCase();
  if ((text.match(/https?:\/\//g) || []).length > 2) flags.push('Several links');
  if (/(.)\1{11,}/u.test(text)) flags.push('Unusually repeated characters');
  if (/\b(kill you|i will hurt you|go kill yourself|i will find you and hurt you)\b/i.test(text)) flags.push('Possible threat or encouragement of harm');
  if (/\b(doxx|doxing|home address is|phone number is)\b/i.test(text)) flags.push('Possible private-information exposure');
  if (FLAG_TERMS.some(term => term && text.includes(String(term).toLowerCase()))) flags.push('Configured keyword match');
  return flags;
}

function moderationKeyboard(kind, id) {
  return { inline_keyboard: [[
    { text: '✅ Approve & publish', callback_data: `${kind}:approve:${id}` },
    { text: '✋ Reject', callback_data: `${kind}:reject:${id}` },
  ]] };
}

function reviewCaption(title, category, content, mediaType) {
  const flags = moderationFlags(content, mediaType);
  const body = String(content || (mediaType ? '[Media submission — please review it manually]' : '[No text]'));
  return `${title}\n${category ? `Category: ${category}\n` : ''}Checks: ${flags.length ? flags.join('; ') : 'No basic text flags'}\n\n${body}`;
}

async function sendReviewCard(adminId, { title, category, content, mediaType, mediaFileId, keyboard }) {
  const caption = reviewCaption(title, category, content, mediaType);
  if (mediaType === 'photo' && mediaFileId) {
    return api.sendPhoto({ chat_id: adminId, photo: mediaFileId, caption: caption.slice(0, 950), reply_markup: keyboard });
  }
  if (mediaType === 'video' && mediaFileId) {
    return api.sendVideo({ chat_id: adminId, video: mediaFileId, caption: caption.slice(0, 950), reply_markup: keyboard });
  }
  if (mediaType === 'voice' && mediaFileId) {
    return api.sendVoice({ chat_id: adminId, voice: mediaFileId, caption: caption.slice(0, 950), reply_markup: keyboard });
  }
  if (mediaType === 'audio' && mediaFileId) {
    return api.sendAudio({ chat_id: adminId, audio: mediaFileId, caption: caption.slice(0, 950), reply_markup: keyboard });
  }
  if (mediaType === 'document_audio' && mediaFileId) {
    return api.sendDocument({ chat_id: adminId, document: mediaFileId, caption: caption.slice(0, 950), reply_markup: keyboard });
  }
  return api.sendMessage({ chat_id: adminId, text: caption, reply_markup: keyboard });
}

async function notifyAdmins(payload, keyboard) {
  const results = await Promise.allSettled( // one moderator being unavailable must not block the others
    payload.adminIds.map(adminId => sendReviewCard(adminId, { ...payload, keyboard }))
  );
  const delivered = results.filter(result => result.status === 'fulfilled').length;
  if (!delivered) throw new Error('No moderator could be reached. Use /queue in a moderator private chat to recover pending items.');
  return delivered;
}

export async function notifySubmissionAdmins(submission, adminIds) {
  const category = (submission.categories || []).map(key => CATEGORY_NAMES[key] || key).join(', ');
  return notifyAdmins({
    adminIds,
    title: `🛡️ C VENT · CONFESSION REVIEW #${submission.id}`,
    category,
    content: submission.content,
    mediaType: submission.media_type || (submission.photo_file_id ? 'photo' : null),
    mediaFileId: submission.media_file_id || submission.photo_file_id || null,
  }, moderationKeyboard('mod', submission.id));
}

export async function notifyReplyAdmins(reply, submission, adminIds) {
  const mediaType = reply.media_type || null;
  return notifyAdmins({
    adminIds,
    title: `🛡️ C VENT · ANONYMOUS REPLY REVIEW (for #${submission.public_number})`,
    category: '',
    content: reply.content,
    mediaType,
    mediaFileId: reply.media_file_id || null,
  }, moderationKeyboard('reply', reply.id));
}

export async function notifySubmissionAdmin(submission, adminId) {
  return notifySubmissionAdmins(submission, [adminId]);
}
export async function notifyReplyAdmin(reply, submission, adminId) {
  return notifyReplyAdmins(reply, submission, [adminId]);
}
