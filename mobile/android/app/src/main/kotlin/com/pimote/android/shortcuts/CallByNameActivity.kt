package com.pimote.android.shortcuts

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import com.pimote.android.app.MainActivity
import com.pimote.android.app.pimoteContainer
import com.pimote.android.session.buildSessionProjectGroups
import com.pimote.android.session.sessionsInCallOrder
import com.pimote.android.telephony.PhoneAccountRules
import com.pimote.android.util.L
import kotlin.math.max

/**
 * Headless trampoline activity (`Theme.NoDisplay`). Reads
 * `intent.getStringExtra("participantName")`, resolves it to a pimote URI,
 * and dispatches via [CallByPimoteUri].
 *
 * Resolution order:
 *  1. Call the first open session in call order for the fallback utterance.
 *     If none is open, call the first folder.
 *  2. Else: search known shortcut capability parameters for an exact match.
 *  3. Else: [ShortcutsSync.resolveByFuzzyMatch] over the full project list.
 *  4. Else: launch MainActivity (defensive) and finish.
 */
class CallByNameActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            dispatch()
        } catch (t: Throwable) {
            L.w("Shortcuts", "CallByNameActivity dispatch failed: ${t.message}", t)
        } finally {
            finish()
        }
    }

    private fun dispatch() {
        val participantName = intent?.getStringExtra("participantName")?.trim().orEmpty()
        L.i("Shortcuts", "CallByNameActivity received participantName='$participantName'")
        val container = pimoteContainer
        val directory = container.sessionRepository.directory.value
        val projects = directory.projects
        val groups = buildSessionProjectGroups(projects, directory.openSessions)

        // Recognize fallback path: explicit FALLBACK_PARAMETER, empty/missing
        // participantName, OR any FALLBACK_SYNONYM that arrived as a raw
        // pass-through.
        val isFallbackUtterance = participantName == ShortcutsSync.FALLBACK_PARAMETER ||
            participantName.isEmpty() ||
            ShortcutsSync.FALLBACK_SYNONYMS.any { it.equals(participantName, ignoreCase = true) }

        val pimoteUri: String? = when {
            isFallbackUtterance -> {
                val topSession = directory.sessionsInCallOrder().firstOrNull()
                val topProject = groups.firstOrNull()
                when {
                    topSession != null -> "pimote:${PhoneAccountRules.sessionHandleId(topSession.sessionId)}"
                    topProject != null -> "pimote:${PhoneAccountRules.projectHandleId(topProject.project.folderPath)}"
                    else -> {
                        Toast.makeText(this, "No open sessions or projects available", Toast.LENGTH_SHORT).show()
                        null
                    }
                }
            }
            else -> {
                val cap = max(container.shortcutManagerFacade.getMaxShortcutCountPerActivity(), 2)
                val desired = ShortcutsSync.computeDesiredShortcuts(groups, cap)
                // Exact-match scans both capabilityParameter (the canonical
                // shortLabel) and the synonym set. Synonyms are exactly the
                // utterances Assistant is bound to via addCapabilityBinding,
                // so any of them coming back is a deterministic project match
                // and shouldn't depend on the fuzzy fallback's threshold.
                val match = desired.firstOrNull { s ->
                    if (s.shortcutId == ShortcutsSync.FALLBACK_SHORTCUT_ID) return@firstOrNull false
                    s.capabilityParameter.equals(participantName, ignoreCase = true) ||
                        s.synonyms.any { it.equals(participantName, ignoreCase = true) }
                }
                match?.pimoteUri
                    ?: ShortcutsSync.resolveByFuzzyMatch(participantName, projects)
            }
        }

        L.i("Shortcuts", "resolved isFallback=$isFallbackUtterance pimoteUri=$pimoteUri")
        if (pimoteUri != null) {
            CallByPimoteUri.placeCall(applicationContext, pimoteUri, container.telecomFacade)
            return
        }

        // Defensive fallback: resolution failed for a *non-fallback* utterance.
        // Surface MainActivity so the user lands somewhere coherent rather
        // than a silent dismiss. When the utterance was a fallback synonym /
        // empty / FALLBACK_PARAMETER and we still got null, the toast inside
        // the fallback branch is the right user-facing response — don't
        // additionally launch MainActivity in that case.
        if (!isFallbackUtterance) {
            startActivity(
                Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }
    }
}
