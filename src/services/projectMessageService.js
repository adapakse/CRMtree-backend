'use strict';
// services/projectMessageService.js
//
// Chat threads of the Projects module: the general project thread
// (taskId = null) and one thread per task. Who may open a thread is decided
// by the caller (project membership / task visibility); every member who
// can open a thread may also write in it. Only the author may correct an own
// message or take it back, and only for CHANGE_WINDOW_HOURS after writing it; a
// taken-back message stays in the thread as an empty "deleted" entry. What a
// corrected message said before is kept (project_message_versions) and shown
// to whoever manages the project — the text of a taken-back one to nobody.
//
// Read state is one marker per person and thread (project_message_reads):
// how far that person has read. Unread counts, the "read" ticks of a message
// and the badge of the phone's app icon all come from it.

const db = require('../config/database');
const { httpError } = require('../utils/httpError');
const pushService = require('./pushService');
const logger = require('../utils/logger');

const THREAD_PAGE_SIZE = 200;
// Long enough to fix a slip, too short to rewrite what others already rely on.
const CHANGE_WINDOW_HOURS = 24;
const PUSH_EXCERPT_LENGTH = 140;

// The members a thread is addressed to, with how far each has read it. A task
// thread is hidden from an external participant who is not assigned to the task.
const THREAD_AUDIENCE_SQL = `
  SELECT member.user_id, u.display_name, r.last_read_at
  FROM project_members member
  JOIN users u ON u.id = member.user_id AND u.is_active
  LEFT JOIN project_message_reads r
    ON r.user_id = member.user_id AND r.project_id = member.project_id
   AND r.task_id IS NOT DISTINCT FROM $2::uuid
  WHERE member.project_id = $1
    AND ($2::uuid IS NULL OR member.role <> 'external_participant' OR EXISTS (
      SELECT 1 FROM project_task_assignees a WHERE a.task_id = $2::uuid AND a.user_id = member.user_id))
  ORDER BY u.last_name, u.first_name`;

async function listThreadAudience({ projectId, taskId = null }) {
  const { rows } = await db.query(THREAD_AUDIENCE_SQL, [projectId, taskId]);
  return rows;
}

// Who of the audience has read the message, and whether that is everyone it
// was addressed to. The author is not a reader of an own message.
function withReadState(message, audience) {
  const recipients = audience.filter((member) => member.user_id !== message.author_id);
  const readers = recipients.filter(
    (member) => member.last_read_at && member.last_read_at >= message.created_at,
  );
  const { deleted_at: deletedAt, ...visible } = message;
  return {
    ...visible,
    // A taken-back message keeps its place in the thread but not its text.
    body: deletedAt ? '' : message.body,
    is_deleted: Boolean(deletedAt),
    read_by: readers.map((member) => ({ user_id: member.user_id, display_name: member.display_name })),
    is_read_by_all: recipients.length > 0 && readers.length === recipients.length,
  };
}

// The earlier wordings of the given messages, oldest first, per message id.
async function loadPreviousVersions(messageIds) {
  if (!messageIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT message_id, body, written_at, replaced_at FROM project_message_versions
     WHERE message_id = ANY($1::uuid[]) ORDER BY replaced_at`,
    [messageIds],
  );
  const byMessage = new Map();
  for (const { message_id: messageId, ...version } of rows) {
    byMessage.set(messageId, [...(byMessage.get(messageId) || []), version]);
  }
  return byMessage;
}

// Returns the newest THREAD_PAGE_SIZE messages of the thread, oldest first.
// With includesHistory (the project manager, the tenant admin) a corrected
// message also carries what it said before.
async function listMessages({ projectId, taskId = null, includesHistory = false }) {
  const [{ rows }, audience] = await Promise.all([
    db.query(
      `SELECT * FROM (
         SELECT m.id, m.body, m.created_at, m.author_id, m.kind, m.edited_at, m.deleted_at,
                u.display_name AS author_name
         FROM project_messages m
         LEFT JOIN users u ON u.id = m.author_id
         WHERE m.project_id = $1 AND m.task_id IS NOT DISTINCT FROM $2
         ORDER BY m.created_at DESC
         LIMIT ${THREAD_PAGE_SIZE}
       ) newest
       ORDER BY created_at`,
      [projectId, taskId],
    ),
    listThreadAudience({ projectId, taskId }),
  ]);
  const messages = rows.map((message) => withReadState(message, audience));
  if (!includesHistory) return messages;
  const versions = await loadPreviousVersions(
    rows.filter((message) => message.edited_at && !message.deleted_at).map((message) => message.id),
  );
  return messages.map((message) => (versions.has(message.id)
    ? { ...message, previous_versions: versions.get(message.id) }
    : message));
}

/**
 * Moves the person's read marker of the thread forward — to the given message
 * (the newest one the client has shown) or, without it, to now. The marker
 * never moves back.
 */
async function markThreadRead({ tenantId, projectId, taskId = null, userId, lastMessageId = null }) {
  const conflictTarget = taskId
    ? '(user_id, task_id) WHERE task_id IS NOT NULL'
    : '(user_id, project_id) WHERE task_id IS NULL';
  await db.query(
    `INSERT INTO project_message_reads (tenant_id, project_id, task_id, user_id, last_read_at)
     VALUES ($1, $2, $3::uuid, $4, COALESCE(
       (SELECT m.created_at FROM project_messages m
         WHERE m.id = $5::uuid AND m.project_id = $2 AND m.task_id IS NOT DISTINCT FROM $3::uuid),
       now()))
     ON CONFLICT ${conflictTarget}
     DO UPDATE SET last_read_at = GREATEST(project_message_reads.last_read_at, EXCLUDED.last_read_at)`,
    [tenantId, projectId, taskId, userId, lastMessageId],
  );
}

// `kind` marks a message the system wrote for the author — today only
// 'review_return', the comment of a task returned for revision.
async function postMessage({ tenantId, projectId, taskId = null, author, body, kind = null }) {
  const { rows: [message] } = await db.query(
    `INSERT INTO project_messages (tenant_id, project_id, task_id, author_id, body, kind)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, body, created_at, author_id, kind`,
    [tenantId, projectId, taskId, author.id, body, kind],
  );
  // Whoever writes in a thread has read it up to that message.
  await markThreadRead({ tenantId, projectId, taskId, userId: author.id, lastMessageId: message.id });
  return { ...message, author_name: author.display_name, read_by: [], is_read_by_all: false };
}

// Unread messages per person and thread, only in projects the person is a
// member of and only in threads the person may open. Messages from before
// the person joined the project do not count.
// The message when it is the user's own and can still be changed: not taken
// back already and not the record of a review decision.
async function findOwnMessage({ projectId, messageId, userId }) {
  const { rows: [message] } = await db.query(
    `SELECT id, author_id, kind, deleted_at, task_id, tenant_id, body, created_at, edited_at,
            created_at < now() - make_interval(hours => $3) AS is_too_old
     FROM project_messages WHERE id = $1 AND project_id = $2`,
    [messageId, projectId, CHANGE_WINDOW_HOURS],
  );
  if (!message || message.deleted_at) throw httpError(404, 'Message not found', 'CHAT_MESSAGE_NOT_FOUND');
  if (message.author_id !== userId) throw httpError(403, 'Only the author may change a message', 'CHAT_MESSAGE_NOT_OWN');
  if (message.kind) throw httpError(409, 'This message records a decision and cannot be changed', 'CHAT_MESSAGE_LOCKED');
  if (message.is_too_old) {
    throw httpError(409, 'A message can be changed only for 24 hours after it was written', 'CHAT_MESSAGE_TOO_OLD');
  }
  return message;
}

async function editMessage({ projectId, messageId, userId, body }) {
  const current = await findOwnMessage({ projectId, messageId, userId });
  if (current.body === body) return { ...current, is_deleted: false };
  const message = await db.transaction(async (client) => {
    await client.query(
      `INSERT INTO project_message_versions (tenant_id, message_id, body, written_at)
       VALUES ($1, $2, $3, $4)`,
      [current.tenant_id, messageId, current.body, current.edited_at || current.created_at],
    );
    const { rows: [updated] } = await client.query(
      `UPDATE project_messages SET body = $1, edited_at = now() WHERE id = $2
       RETURNING id, body, created_at, author_id, kind, edited_at`,
      [body, messageId],
    );
    return updated;
  });
  return { ...message, is_deleted: false };
}

/**
 * Takes an own message back. It stops counting as unread, so the app-icon
 * number of everyone it was addressed to is corrected.
 */
async function deleteMessage({ tenantId, projectId, messageId, userId, push = pushService }) {
  const message = await findOwnMessage({ projectId, messageId, userId });
  await db.query('UPDATE project_messages SET deleted_at = now() WHERE id = $1', [messageId]);
  listThreadAudience({ projectId, taskId: message.task_id })
    .then((audience) => Promise.all(
      audience
        .filter((member) => member.user_id !== userId)
        .map((member) => syncIconBadge({ tenantId, userId: member.user_id, push })),
    ))
    .catch((err) => logger.warn('Project chat: badge sync after delete failed', { error: err.message }));
}

async function countUnreadByThread({ tenantId, userIds }) {
  const { rows } = await db.query(
    `SELECT me.user_id, m.project_id, m.task_id, COUNT(*)::int AS unread
     FROM project_messages m
     JOIN project_members me ON me.project_id = m.project_id AND me.user_id = ANY($2::uuid[])
     LEFT JOIN project_message_reads r
       ON r.user_id = me.user_id AND r.project_id = m.project_id
      AND r.task_id IS NOT DISTINCT FROM m.task_id
     WHERE m.tenant_id = $1
       AND m.deleted_at IS NULL
       AND m.author_id IS DISTINCT FROM me.user_id
       AND m.created_at > GREATEST(COALESCE(r.last_read_at, me.created_at), me.created_at)
       AND (m.task_id IS NULL OR me.role <> 'external_participant' OR EXISTS (
         SELECT 1 FROM project_task_assignees a WHERE a.task_id = m.task_id AND a.user_id = me.user_id))
     GROUP BY me.user_id, m.project_id, m.task_id`,
    [tenantId, userIds],
  );
  return rows;
}

/**
 * The person's unread chat messages: the total for the menu and the app icon,
 * and per project — the general thread and each task thread apart.
 */
async function getUnreadSummary({ tenantId, userId }) {
  const rows = await countUnreadByThread({ tenantId, userIds: [userId] });
  const projects = new Map();
  let total = 0;
  for (const row of rows) {
    total += row.unread;
    if (!projects.has(row.project_id)) {
      projects.set(row.project_id, { project_id: row.project_id, unread: 0, general_unread: 0, tasks: [] });
    }
    const project = projects.get(row.project_id);
    project.unread += row.unread;
    if (row.task_id) project.tasks.push({ task_id: row.task_id, unread: row.unread });
    else project.general_unread = row.unread;
  }
  return { total, projects: [...projects.values()] };
}

/**
 * Pushes a new message to the phones of everyone else in the thread, with the
 * recipient's unread total as the number on the app icon. Best effort: never
 * throws, and does nothing while push is not configured.
 */
async function notifyNewMessage({ tenantId, project, task = null, author, message, push = pushService }) {
  if (!push.isConfigured()) return;
  try {
    const audience = await listThreadAudience({ projectId: project.id, taskId: task?.id || null });
    const recipientIds = audience.map((member) => member.user_id).filter((id) => id !== author.id);
    if (!recipientIds.length) return;
    const unreadRows = await countUnreadByThread({ tenantId, userIds: recipientIds });
    const badgeByUserId = {};
    for (const row of unreadRows) badgeByUserId[row.user_id] = (badgeByUserId[row.user_id] || 0) + row.unread;
    const excerpt = message.body.length > PUSH_EXCERPT_LENGTH
      ? `${message.body.slice(0, PUSH_EXCERPT_LENGTH - 1)}…`
      : message.body;
    await push.sendToUsers({
      userIds: recipientIds,
      kind: 'projectMessage',
      params: {
        threadName: task ? `${project.key}-${task.task_number} ${task.name}` : project.name,
        authorName: author.display_name || author.email,
        excerpt,
      },
      data: {
        source_type: 'project_message', project_id: project.id,
        ...(task ? { task_id: task.id } : {}),
      },
      badgeByUserId,
      // One tag per message, opening with its thread: the app removes the
      // thread's notifications from the phone when the thread is read there.
      tag: `project_message:${project.id}:${task ? task.id : 'project'}:${message.id}`,
    });
  } catch (error) {
    // The message is saved; a notification that could not be prepared must not fail the request.
    logger.warn('[project chat] Push about a new message failed', { error: error.message });
  }
}

/**
 * After the person has read a thread: brings the number on the app icon of
 * their iPhones down to what is still unread. Best effort, like every push.
 */
async function syncIconBadge({ tenantId, userId, push = pushService }) {
  if (!push.isConfigured()) return;
  try {
    const { total } = await getUnreadSummary({ tenantId, userId });
    await push.syncIconBadge({ userId, badge: total });
  } catch (error) {
    logger.warn('[project chat] Updating the icon badge failed', { error: error.message });
  }
}

module.exports = {
  CHANGE_WINDOW_HOURS,
  listMessages, postMessage, editMessage, deleteMessage, markThreadRead, getUnreadSummary, notifyNewMessage,
  syncIconBadge,
};
