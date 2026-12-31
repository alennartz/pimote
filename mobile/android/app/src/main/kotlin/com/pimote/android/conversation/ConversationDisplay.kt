package com.pimote.android.conversation

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/**
 * Pure presentation helpers for the in-app contacts screen. Mirrors the
 * display logic in `client/src/lib/components/ConversationItem.svelte` and
 * `client/src/lib/format-relative-time.ts`.
 */

/**
 * User-visible name for a conversation. Fallback chain:
 *   1. `name` if non-blank.
 *   2. `firstMessage` truncated to 60 chars (with a trailing `…`
 *      when truncation occurred).
 *   3. `"Conversation <first 8 chars of the conversation UUID>"`.
 */
fun conversationDisplayName(conversation: ConversationMeta): String {
    val name = conversation.name
    if (!name.isNullOrBlank()) return name
    val first = conversation.firstMessage
    if (first?.trim() == "<voice_call_started/>") return conversation.workspaceName
    if (!first.isNullOrBlank()) {
        return if (first.length > 60) first.take(60) + "…" else first
    }
    return "Conversation ${conversation.conversationId.substringAfter('~').take(8)}"
}

/**
 * Shorten a working-directory path for inline display.
 *
 * - 0–2 non-empty segments ⇒ returns the input unchanged.
 * - 3+ non-empty segments ⇒ returns `"…/" + lastTwoSegments.joinToString("/")`.
 *
 * Trailing slashes and consecutive slashes are tolerated and collapsed.
 */
fun shortenCwd(cwd: String): String {
    val segs = cwd.split('/').filter { it.isNotEmpty() }
    if (segs.size <= 2) return cwd
    return "…/" + segs.takeLast(2).joinToString("/")
}

/**
 * Returns the cwd label for a conversation if and only if `conversation.cwd` is
 * non-null, non-blank, and not equal to `workspacePath`. Otherwise null —
 * which suppresses the row's cwd subline (PWA parity: don't repeat the
 * workspace path under its own conversation).
 */
fun cwdLabelFor(conversation: ConversationMeta, workspacePath: String): String? {
    val cwd = conversation.cwd ?: return null
    if (cwd.isBlank()) return null
    if (cwd == workspacePath) return null
    return shortenCwd(cwd)
}

private val absoluteDateFormatter: DateTimeFormatter =
    DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withZone(ZoneId.systemDefault())

/**
 * Format an ISO-8601 timestamp as a relative-time string.
 *
 * - `< 60s` since [nowMillis] ⇒ `"just now"`.
 * - `< 60m` ⇒ `"<n>m ago"`.
 * - `< 24h` ⇒ `"<n>h ago"`.
 * - `< 30d` ⇒ `"<n>d ago"`.
 * - else ⇒ a locale-formatted absolute date string.
 *
 * Negative diffs (clock skew) are treated as `"just now"`. Unparseable
 * input returns the input verbatim (best-effort fallback).
 *
 * [nowMillis] is injected rather than read from
 * `System.currentTimeMillis()` so the function is deterministic.
 */
fun formatRelativeTime(isoTimestamp: String, nowMillis: Long): String {
    val parsed = try {
        Instant.parse(isoTimestamp)
    } catch (_: Throwable) {
        return isoTimestamp
    }
    return formatRelativeTimeMillis(parsed.toEpochMilli(), nowMillis)
}

/**
 * Format an epoch-millisecond timestamp as a relative-time string using the
 * same buckets as [formatRelativeTime].
 */
fun formatRelativeTimeMillis(epochMillis: Long, nowMillis: Long): String {
    val diffMs = nowMillis - epochMillis
    if (diffMs < 0) return "just now"
    val diffSec = diffMs / 1000
    val diffMin = diffSec / 60
    val diffHr = diffMin / 60
    val diffDay = diffHr / 24
    return when {
        diffSec < 60 -> "just now"
        diffMin < 60 -> "${diffMin}m ago"
        diffHr < 24 -> "${diffHr}h ago"
        diffDay < 30 -> "${diffDay}d ago"
        else -> absoluteDateFormatter.format(Instant.ofEpochMilli(epochMillis))
    }
}
