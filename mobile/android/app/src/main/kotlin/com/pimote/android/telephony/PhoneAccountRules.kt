package com.pimote.android.telephony

private const val PIMOTE_URI_SCHEME: String = "pimote"

/** Dial URIs and labels shared by the phone picker, Android Auto and Assistant shortcuts. */
object PhoneAccountRules {
    const val INTERPRETER_URI = "pimote:voice-interpreter"

    /**
     * Returns the last path segment of [workspacePath]'s parent — the configured
     * server-side "root" segment that groups workspaces (e.g. "repos", "work").
     * Returns null if the parent has no segment (root-of-filesystem edge case)
     * or the input is malformed. Pure; uses '/' as the only separator.
     *
     * Examples:
     * - `/home/user/repos/pimote` -> `"repos"`
     * - `/repos/pimote` -> `"repos"`
     * - `/pimote` -> `null`
     * - `pimote` -> `null`
     * - `""` -> `null`
     */
    fun rootSegmentOf(workspacePath: String): String? {
        if (workspacePath.isEmpty()) return null
        val segments = workspacePath.split('/').filter { it.isNotEmpty() }
        // Need at least a parent segment + the basename — i.e. >= 2 segments.
        if (segments.size < 2) return null
        return segments[segments.size - 2]
    }

    /** Encode a workspacePath into the `project:<base64>` dial handle. */
    fun workspaceHandleId(workspacePath: String): String {
        val enc = java.util.Base64.getUrlEncoder().withoutPadding()
            .encodeToString(workspacePath.toByteArray(Charsets.UTF_8))
        return "project:$enc"
    }

    /** Encode a conversationId into the `conversation:<id>` dial handle. */
    fun conversationHandleId(conversationId: String): String = "conversation:$conversationId"

    /**
     * Decode a Pimote dial URI of the form [INTERPRETER_URI], `pimote:conversation:<id>` or
     * `pimote:project:<base64url(workspacePath)>`. Returns null on
     * unparseable input.
     */
    fun parseDialUri(uri: String): ParsedDial? {
        if (uri == INTERPRETER_URI) return ParsedDial.VoiceInterpreter
        // Accept both literal and percent-encoded separators.
        val parsed = try { java.net.URI(uri) } catch (_: Throwable) { return null }
        if (parsed.scheme != PIMOTE_URI_SCHEME) return null
        val ssp = parsed.schemeSpecificPart ?: return null
        return when {
            ssp.startsWith("conversation:") -> {
                val id = ssp.removePrefix("conversation:")
                if (id.isBlank()) null else ParsedDial.Conversation(id)
            }
            ssp.startsWith("project:") -> {
                val enc = ssp.removePrefix("project:")
                val path = try {
                    String(java.util.Base64.getUrlDecoder().decode(enc), Charsets.UTF_8)
                } catch (_: Throwable) {
                    return null
                }
                if (path.isBlank()) null else ParsedDial.Workspace(path)
            }
            else -> null
        }
    }

    sealed interface ParsedDial {
        data object VoiceInterpreter : ParsedDial
        data class Conversation(val conversationId: String) : ParsedDial
        data class Workspace(val workspacePath: String) : ParsedDial
    }

    /**
     * Apply the sanitization pipeline to [raw]. Returns null if the result is
     * empty (caller skips the entity).
     */
    fun sanitize(raw: String): String? {
        val replaced = buildString(raw.length) {
            for (c in raw) {
                if (c in '\u0000'..'\u001F') append(' ') else append(c)
            }
        }
        val collapsed = replaced.trim().replace(Regex("\\s+"), " ")
        if (collapsed.isEmpty()) return null
        val it = java.text.BreakIterator.getCharacterInstance()
        it.setText(collapsed)
        var count = 0
        var end = 0
        var next = it.next()
        while (next != java.text.BreakIterator.DONE) {
            count++
            end = next
            if (count >= 50) break
            next = it.next()
        }
        val truncated = if (count >= 50) collapsed.substring(0, end) else collapsed
        return truncated.ifEmpty { null }
    }

    /**
     * Derive unique short labels for the given set of workspace paths. Returns a
     * map from workspacePath → label. Non-colliding paths use just their
     * basename; colliding paths walk up segment-by-segment until labels are
     * globally unique within [workspacePaths].
     */
    fun disambiguateWorkspaceLabels(workspacePaths: Collection<String>): Map<String, String> {
        val paths = workspacePaths.distinct()
        val segments = paths.associateWith { p ->
            p.split('/').filter { it.isNotEmpty() }
        }
        val depth = paths.associateWith { 1 }.toMutableMap()
        fun labelFor(p: String): String {
            val segs = segments[p]!!
            val d = depth[p]!!.coerceAtMost(segs.size).coerceAtLeast(1)
            return segs.takeLast(d).joinToString("/")
        }
        repeat(64) {
            val labels = paths.associateWith { labelFor(it) }
            val byLabel = labels.entries.groupBy({ it.value }, { it.key })
            val collisions = byLabel.filterValues { it.size > 1 }
            if (collisions.isEmpty()) return labels
            for ((_, colliders) in collisions) {
                for (p in colliders) {
                    val segs = segments[p]!!
                    if (depth[p]!! < segs.size) depth[p] = depth[p]!! + 1
                }
            }
        }
        return paths.associateWith { labelFor(it) }
    }
}
