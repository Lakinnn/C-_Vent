import { api, db } from 'sdk';
import { eq, lt } from 'sdk/db';
import {
  user_sessions, submissions, anonymous_replies, user_rate_limits,
} from '../schema.js';
import {
  ADMIN_IDS, GROUP_ID, CATEGORY_NAMES, RATE_WINDOW_SECONDS, RATE_LIMIT_COUNT,
  RATE_BLOCK_SECONDS, RATE_METADATA_TTL_SECONDS, SESSION_TTL_SECONDS,
  MAX_TEXT_LENGTH, MAX_CAPTION_LENGTH, isAdmin, escapeError,
} from '../lib/config.js';
import {
  notifySubmissionAdmins, notifyReplyAdmins, notifySubmissionAdmin, notifyReplyAdmin, moderationFlags,
} from '../lib/moderation.js';
import { publishConfession, publishAnonymousReply } from '../lib/publishing.js';

const now = () => new Date();
const timeOf = value => value instanceof Date ? value.getTime() : new Date(value).getTime();

async function checkAndRecordRate(userId) {
  const current = now();
  const cutoff = new Date(current.getTime() - RATE_METADATA_TTL_SECONDS * 1000);
  // Opportunistic retention cleanup: old sender-level anti-spam metadata expires.
await db.delete(user_rate_limits)
  .where(lt(user_rate_limits.updated_at, cutoff.getTime()))
  .run();

  const row = await db.select().from(user_rate_limits)
    .where(eq(user_rate_limits.user_id, userId)).get();
  if (row?.blocked_until && timeOf(row.blocked_until) > current.getTime()) return { blocked: true };

  const wasBlocked = row?.blocked_until && timeOf(row.blocked_until) <= current.getTime();
  const windowStart = row?.window_started_at ? timeOf(row.window_started_at) : null;
  const withinWindow = !wasBlocked && windowStart && current.getTime() - windowStart < RATE_WINDOW_SECONDS * 1000;
  const count = withinWindow ? Number(row.message_count || 0) + 1 : 1;
  const started = withinWindow ? new Date(windowStart) : current;
  const blockedUntil = count > RATE_LIMIT_COUNT ? new Date(current.getTime() + RATE_BLOCK_SECONDS * 1000) : null;

  await db.insert(user_rate_limits).values({
    user_id: userId,
    window_started_at: started,
    message_count: count,
    blocked_until: blockedUntil,
    updated_at: current,
  }).onConflictDoUpdate({
    target: user_rate_limits.user_id,
    set: { window_started_at: started, message_count: count, blocked_until: blockedUntil, updated_at: current },
  }).run();
  return { blocked: Boolean(blockedUntil) };
}

async function getLiveSession(userId) {
  const session = await db.select().from(user_sessions).where(eq(user_sessions.user_id, userId)).get();
  if (!session) return null;
  if (now().getTime() - timeOf(session.updated_at) > SESSION_TTL_SECONDS * 1000) {
    await db.delete(user_sessions).where(eq(user_sessions.user_id, userId)).run();
    return null;
  }
  return session;
}

function extractPayload(message) {
  const photo = message.photo?.at(-1);
  const video = message.video;
  const voice = message.voice;
  const audio = message.audio;
  const documentAudio = message.document && (
    String(message.document.mime_type || '').toLowerCase().startsWith('audio/') ||
    /\.(mp3|m4a|wav|ogg|flac|aac|opus)$/i.test(String(message.document.file_name || ''))
  ) ? message.document : null;
  const media = photo || video || voice || audio || documentAudio;
  return {
    mediaType: photo ? 'photo' : video ? 'video' : voice ? 'voice' : audio ? 'audio' : documentAudio ? 'document_audio' : null,
    mediaFileId: media?.file_id || null,
    photoFileId: photo?.file_id || null,
    content: String(message.caption ?? message.text ?? '').trim(),
    hasPayload: Boolean(message.text || media),
  };
}

async function startAnonymousReply(userId, chatId, publicNumber) {
  if (!Number.isInteger(publicNumber) || publicNumber < 1) {
    await api.sendMessage({ chat_id: chatId, text: 'That Reply link doesn’t look right. Open the Reply button on a current C Vent post and try again. 🙂' });
    return;
  }
  const post = await db.select().from(submissions).where(eq(submissions.public_number, publicNumber)).get();
  if (!post || post.status !== 'approved' || !post.published_message_id) {
    await api.sendMessage({ chat_id: chatId, text: `I can’t find an active C Vent post numbered #${publicNumber}. It may have been removed.` });
    return;
  }
  const existing = await getLiveSession(userId);
  if (existing) {
    await api.sendMessage({ chat_id: chatId, text: 'You already have an unfinished message. Send /cancel first, then tap Reply again so your draft doesn’t get mixed up. 🌿' });
    return;
  }
  await db.insert(user_sessions).values({
    user_id: userId,
    state: 'awaiting_reply',
    categories: [],
    target_submission_id: post.id,
    updated_at: now(),
  }).run();
  await api.sendMessage({ chat_id: chatId, text:
    `💬 You’re replying anonymously to C Vent #${publicNumber}.\n\n` +
    'Send your text, photo, video, voice note, or audio file here. A moderator will review it before it appears in the discussion.\n\n' +
    'Your Telegram name and username will not be shown with the public reply. Use /cancel if you change your mind.'
  });
}

async function sendQueueToAdmin(adminId) {
  const pendingPosts = await db.select().from(submissions).where(eq(submissions.status, 'pending')).limit(10).all();
  const pendingReplies = await db.select().from(anonymous_replies).where(eq(anonymous_replies.status, 'pending')).limit(10).all();
  let delivered = 0;
  for (const item of pendingPosts) {
    try { await notifySubmissionAdmin(item, adminId); delivered++; }
    catch (error) { console.error('Queue confession notification failed:', escapeError(error)); }
  }
  for (const item of pendingReplies) {
    const parent = await db.select().from(submissions).where(eq(submissions.id, item.submission_id)).get();
    if (!parent || parent.status !== 'approved') continue;
    try { await notifyReplyAdmin(item, parent, adminId); delivered++; }
    catch (error) { console.error('Queue reply notification failed:', escapeError(error)); }
  }
  const totalPending = pendingPosts.length + pendingReplies.length;
  let summary;
  if (!totalPending) summary = '✨ Your review queue is clear. There are no pending items right now.';
  else if (delivered) summary = `📬 Sent ${delivered} review card(s). The queue check is limited to the first 10 confessions and 10 replies. There are ${totalPending} pending item(s) in that batch.`;
  else summary = `⚠️ I found ${totalPending} pending item(s), but couldn’t send their review cards. Check that this bot is allowed to message you, then try /queue again.`;
  await api.sendMessage({ chat_id: adminId, text: summary });
}

export default async function (message) {
  if (!message?.from || !message.chat) return;
  const userId = Number(message.from.id);
  const chatId = message.chat.id;
  const isPrivate = message.chat.type === 'private';
  const rawCommand = message.text?.trim().split(/\s+/)[0] || '';
  const command = rawCommand.split('@')[0].toLowerCase();
  const commandArg = message.text?.trim().split(/\s+/)[1] || '';

  if (command === '/groupid') {
    if (isPrivate) {
      await api.sendMessage({ chat_id: chatId, text: 'Run /groupid inside the Telegram group where C Vent should publish.' });
    } else {
      await api.sendMessage({ chat_id: chatId, text: `Group detected. Chat ID: ${chatId}\nCopy this into GROUP_ID in config.js.`, reply_to_message_id: message.message_id });
    }
    return;
  }
  
  if (command === '/topicid') {
  if (isPrivate) {
    await api.sendMessage({
      chat_id: chatId,
      text: 'Run /topicid inside the C Vent group topic.'
    });
  } else {
    await api.sendMessage({
      chat_id: chatId,
      text: `Group ID: ${chatId}\nTopic ID: ${message.message_thread_id ?? 'No topic ID detected'}`
    });
  }
  return;
}

  if (!isPrivate) return; // All confession and reply content must arrive in private chat.

  if (command === '/myid') {
    await api.sendMessage({ chat_id: chatId, text: `Your Telegram numeric ID is: ${userId}\nShare it privately with the C Vent owner if you are joining the moderator team. Please don’t post it in the group.` });
    return;
  }

  if (command === '/start') {
    const replyMatch = commandArg.match(/^reply_(\d+)$/i);
    if (replyMatch) {
      await startAnonymousReply(userId, chatId, Number(replyMatch[1]));
      return;
    }
    await api.sendMessage({ chat_id: chatId, text:
      '👋 Welcome to C Vent!\n\n' +
      'This is our section’s anonymous message drop-off spot. Got something to say but feel shy or worried about being judged? You can share it here. Only God can judge us 😁.\n\n' +
      'Choose a category and send text, a photo, a video, a voice note, or an audio file. Confessions and normal anonymous replies publish automatically; flagged messages wait for moderator review. Be honest, kind, and have fun without exposing anyone’s private information.\n\n' +
      '📝 /confess — Start an anonymous confession\n' +
      '💬 /contact — Get moderator help\n' +
      '❓ /help — Show how the bot works\n\n' +
      'You can reply anonymously by tapping Reply on a C Vent post. Your public reply is posted by the bot, not from your Telegram account.'
    });
    return;
  }

  if (command === '/help') {
    await api.sendMessage({ chat_id: chatId, text:
      '⚡️ Here’s how C Vent works:\n\n' +
      '• /confess — choose one category and send your message.\n' +
      '• Reply button — send an anonymous reply privately to the bot.\n' +
      '• View Replies — open the original post and its discussion.\n' +
      '• /cancel — clear an unfinished confession or reply.\n' +
      '• /contact — ask a moderator for help.\n\n' +
      'Confessions and normal anonymous replies publish automatically. Messages flagged by basic safety checks wait for a moderator to approve or reject them. Public posts are shared by C Vent, without your Telegram name or username. Please keep it respectful and don’t share private or identifying information.'
    });
    return;
  }

  if (command === '/contact') {
    await api.sendMessage({ chat_id: chatId, text: '💬 Need a hand? Contact a trusted C Vent moderator or class admin privately. If one moderator is unavailable, another moderator can help keep the review queue moving.' });
    return;
  }

  if (command === '/queue') {
    if (!isAdmin(userId)) {
      await api.sendMessage({ chat_id: chatId, text: 'That command is only available to C Vent moderators.' });
      return;
    }
    await sendQueueToAdmin(chatId);
    return;
  }

  if (command === '/delete') {
    if (!isAdmin(userId)) {
      await api.sendMessage({ chat_id: chatId, text: 'That command is only available to C Vent moderators.' });
      return;
    }
    const publicNumber = Number(commandArg.replace(/^#/, ''));
    if (!Number.isInteger(publicNumber) || publicNumber < 1) {
      await api.sendMessage({ chat_id: chatId, text: 'Use /delete followed by the public post number, for example /delete 6.' });
      return;
    }
    const post = await db.select().from(submissions).where(eq(submissions.public_number, publicNumber)).get();
    if (!post || post.status !== 'approved' || !post.published_message_id) {
      await api.sendMessage({ chat_id: chatId, text: `I couldn’t find an active published post numbered #${publicNumber}.` });
      return;
    }
    const replies = await db.select().from(anonymous_replies).where(eq(anonymous_replies.submission_id, post.id)).all();
    for (const reply of replies) {
      if (reply.published_message_id) {
        try { await api.deleteMessage({ chat_id: reply.published_chat_id || GROUP_ID, message_id: reply.published_message_id }); }
        catch (error) { console.error('Reply cleanup during post deletion failed:', escapeError(error)); }
      }
      await db.update(anonymous_replies).set({ status: 'deleted' }).where(eq(anonymous_replies.id, reply.id)).run();
    }
    await api.deleteMessage({ chat_id: post.published_chat_id || GROUP_ID, message_id: post.published_message_id });
    await db.update(submissions).set({ status: 'deleted' }).where(eq(submissions.id, post.id)).run();
    await api.sendMessage({ chat_id: chatId, text: `Post #${publicNumber} and its published replies have been removed from the group.` });
    return;
  }

  if (command === '/cancel') {
    await db.delete(user_sessions).where(eq(user_sessions.user_id, userId)).run();
    await api.sendMessage({ chat_id: chatId, text: 'Draft cancelled. Nothing from that unfinished message was sent for review. Whenever you’re ready, start again. 🌿' });
    return;
  }

  if (command === '/confess') {
    await db.delete(user_sessions).where(eq(user_sessions.user_id, userId)).run();
    await db.insert(user_sessions).values({ user_id: userId, state: 'selecting_category', categories: [], target_submission_id: null, updated_at: now() }).run();
    await api.sendMessage({ chat_id: chatId, text: '📝 First, choose one category. Then send your text, photo, video, voice note, or audio file. You can add a caption to media if you like. Confessions publish automatically.', reply_markup: { inline_keyboard: [
      [{ text: '🎓 Education', callback_data: 'cat:education' }, { text: '🔥 Roast', callback_data: 'cat:roast' }],
      [{ text: '💭 Other', callback_data: 'cat:other' }],
      [{ text: 'Cancel', callback_data: 'cat:cancel' }],
    ] } });
    return;
  }

  if (command.startsWith('/')) {
    await api.sendMessage({ chat_id: chatId, text: 'I don’t recognize that command. Try /help to see what C Vent can do. 🙂' });
    return;
  }

  try {
    const session = await getLiveSession(userId);
    if (!session) {
      await api.sendMessage({ chat_id: chatId, text: 'Nothing is waiting to be submitted. When you’re ready, use /confess or tap Reply on a C Vent post. 🙂' });
      return;
    }
    if (session.state === 'selecting_category') {
      await api.sendMessage({ chat_id: chatId, text: 'Choose one category using the buttons above first. If you changed your mind, /cancel works too.' });
      return;
    }
    if (!['awaiting_confession', 'awaiting_reply'].includes(session.state)) {
      await api.sendMessage({ chat_id: chatId, text: 'Let’s start fresh — use /confess or tap Reply on a post again.' });
      return;
    }

    const payload = extractPayload(message);
    if (!payload.hasPayload) {
      await api.sendMessage({ chat_id: chatId, text: 'Please send text, a photo, a video, a voice note, or an audio file. You can add a caption to media too.' });
      return;
    }
    if (payload.content.length > (payload.mediaType ? MAX_CAPTION_LENGTH : MAX_TEXT_LENGTH)) {
      await api.sendMessage({ chat_id: chatId, text: payload.mediaType ? 'That caption is a little long. Please keep it under 800 characters.' : 'That message is a little long. Please keep it under 3,000 characters.' });
      return;
    }

    const rate = await checkAndRecordRate(userId);
    if (rate.blocked) {
      await api.sendMessage({ chat_id: chatId, text: 'A quick pause is needed because several messages arrived close together. Please wait about 30 seconds, then try again. 🌿' });
      return;
    }

    if (session.state === 'awaiting_reply') {
      const parent = await db.select().from(submissions).where(eq(submissions.id, session.target_submission_id)).get();
      if (!parent || parent.status !== 'approved' || !parent.published_message_id) {
        await db.delete(user_sessions).where(eq(user_sessions.user_id, userId)).run();
        await api.sendMessage({ chat_id: chatId, text: 'That discussion is no longer available. Your draft session has been cleared.' });
        return;
      }
      const flags = moderationFlags(payload.content, payload.mediaType);
      const needsReview = flags.length > 0;
      const inserted = await db.insert(anonymous_replies).values({
        submission_id: parent.id,
        content: payload.content,
        media_type: payload.mediaType,
        media_file_id: payload.mediaFileId,
        status: needsReview ? 'pending' : 'publishing',
        submitted_at: now(),
      }).returning().run();
      const reply = Array.isArray(inserted) ? inserted[0] : inserted;
      if (!reply?.id) throw new Error('Database did not return the anonymous reply ID');
      await db.delete(user_sessions).where(eq(user_sessions.user_id, userId)).run();
      if (needsReview) {
        await api.sendMessage({ chat_id: chatId, text: '🛡️ Your reply is saved and waiting for a moderator to review a possible content flag. It has not been deleted or automatically rejected.' });
        try { await notifyReplyAdmins(reply, parent, ADMIN_IDS); }
        catch (notifyError) {
          console.error('Reply moderator notification failed:', escapeError(notifyError));
          await api.sendMessage({ chat_id: chatId, text: 'Your reply is saved, but the moderator notification needs attention. Please don’t resend it; a moderator can recover it with /queue.' });
        }
        return;
      }
      try {
        await publishAnonymousReply(reply, parent);
        await api.sendMessage({ chat_id: chatId, text: '📣 Your anonymous reply has been published under C Vent #' + parent.public_number + '. Keep the conversation respectful!' });
      } catch (publishError) {
        console.error('Automatic anonymous reply publishing failed:', publishError?.stack ?? escapeError(publishError));
        await api.sendMessage({ chat_id: chatId, text: 'Your reply is saved, but publishing needs moderator attention. Please do not resend it; a moderator can inspect it with /queue.' });
        try { await notifyReplyAdmins(reply, parent, ADMIN_IDS); }
        catch (notifyError) { console.error('Reply recovery notification failed:', escapeError(notifyError)); }
      }
      return;
    }

    const categories = Array.isArray(session.categories) ? session.categories.slice(0, 1) : [];
    if (!categories.length) {
      await api.sendMessage({ chat_id: chatId, text: 'I couldn’t find your category. Please send /confess and choose one again.' });
      return;
    }
    const flags = moderationFlags(payload.content, payload.mediaType);
    const needsReview = flags.length > 0;
    const inserted = await db.insert(submissions).values({
      categories,
      content: payload.content,
      photo_file_id: payload.photoFileId,
      media_type: payload.mediaType,
      media_file_id: payload.mediaFileId,
      status: needsReview ? 'pending' : 'publishing',
      submitted_at: now(),
    }).returning().run();
    const submission = Array.isArray(inserted) ? inserted[0] : inserted;
    if (!submission?.id) throw new Error('Database did not return the submission ID');

    await db.delete(user_sessions).where(eq(user_sessions.user_id, userId)).run();
    if (needsReview) {
      await api.sendMessage({ chat_id: chatId, text: '🛡️ Your confession is saved and waiting for a moderator to review a possible content flag. It has not been automatically rejected or deleted.' });
      try { await notifySubmissionAdmins(submission, ADMIN_IDS); }
      catch (notifyError) {
        console.error('Confession moderator notification failed:', escapeError(notifyError));
        await api.sendMessage({ chat_id: chatId, text: 'Your confession is saved, but moderator notification needs attention. Please do not resend it; a moderator can recover it with /queue.' });
      }
      return;
    }
    await api.sendMessage({ chat_id: chatId, text: '✅ Your confession was received and is being published to C Vent automatically. Thanks for trusting C Vent.' });
    try {
      const published = await publishConfession(submission);
      await api.sendMessage({ chat_id: chatId, text: `📣 Your confession has been published anonymously in the Section C group as #${published.number}.` });
    } catch (publishError) {
      console.error('Automatic confession publishing failed:', publishError?.stack ?? escapeError(publishError));
      // Keep the saved confession. Notify moderators for manual recovery; never auto-delete or auto-reject it.
      try { await notifySubmissionAdmins(submission, ADMIN_IDS); }
      catch (notifyError) { console.error('Confession recovery notification failed:', escapeError(notifyError)); }
      await api.sendMessage({ chat_id: chatId, text: 'Your confession is saved, but publishing needs moderator attention. Please do not resend it; a moderator can inspect the saved item with /queue.' });
    }
  } catch (error) {
    console.error('Private message handler failed:', error?.stack ?? String(error));
    await api.sendMessage({ chat_id: chatId, text: 'Something went wrong while saving that. Your message may not have been submitted. Please try again in a moment.' });
  }
}
