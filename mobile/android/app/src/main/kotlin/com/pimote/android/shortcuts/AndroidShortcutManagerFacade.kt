package com.pimote.android.shortcuts

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.PersistableBundle
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import com.pimote.android.util.L

/**
 * Production binding over `ShortcutManagerCompat`. Translates
 * [DesiredShortcut] instances to `ShortcutInfoCompat` (with
 * `addCapabilityBinding(...)`, `setRank(...)`, `setLongLived(true)`,
 * `setIntent(...)` pointing at `CallByNameActivity` with `participantName`
 * extra equal to [DesiredShortcut.capabilityParameter]).
 *
 * The four [DesiredShortcut] fields not natively exposed by
 * `ShortcutInfoCompat` getters (`capabilityParameter`, `synonyms`,
 * `pimoteUri`, plus the capability binding itself) are round-tripped via a
 * `PersistableBundle` set with `setExtras` so [getDynamicShortcuts] can
 * reconstruct the original [DesiredShortcut] for diffing.
 */
class AndroidShortcutManagerFacade(
    private val context: Context,
) : ShortcutManagerFacade {

    private companion object {
        const val FALLBACK_MAX = 15
        const val EXTRA_CAPABILITY_PARAMETER = "capabilityParameter"
        const val EXTRA_SYNONYMS = "synonyms"
        const val EXTRA_PIMOTE_URI = "pimoteUri"
        const val CAPABILITY_NAME = "actions.intent.CREATE_CALL"
        const val CAPABILITY_PARAM_NAME = "call.participant.name"
    }

    override fun getMaxShortcutCountPerActivity(): Int {
        val v = ShortcutManagerCompat.getMaxShortcutCountPerActivity(context)
        // The phone settings shortcut shares the launcher's budget with App Actions.
        return (if (v < 2) FALLBACK_MAX else v) - 1
    }

    override fun setDynamicShortcuts(shortcuts: List<DesiredShortcut>) {
        val componentName = ComponentName(context, CallByNameActivity::class.java)
        val infos = shortcuts.map { s ->
            val intent = Intent(Intent.ACTION_VIEW).apply {
                component = componentName
                putExtra("participantName", s.capabilityParameter)
                putExtra("serverId", s.serverId)
                putExtra(EXTRA_PIMOTE_URI, s.pimoteUri)
            }
            val extras = PersistableBundle().apply {
                putString("serverId", s.serverId)
                putString(EXTRA_CAPABILITY_PARAMETER, s.capabilityParameter)
                putStringArray(EXTRA_SYNONYMS, s.synonyms.toTypedArray())
                if (s.pimoteUri != null) putString(EXTRA_PIMOTE_URI, s.pimoteUri)
            }
            ShortcutInfoCompat.Builder(context, s.shortcutId)
                .setShortLabel(s.shortLabel)
                .setLongLabel(s.longLabel)
                .setRank(s.rank)
                .setLongLived(true)
                .setIntent(intent)
                .setExtras(extras)
                .addCapabilityBinding(
                    CAPABILITY_NAME,
                    CAPABILITY_PARAM_NAME,
                    s.synonyms,
                )
                .build()
        }
        ShortcutManagerCompat.setDynamicShortcuts(context, infos)
    }

    override fun getDynamicShortcuts(): List<DesiredShortcut> {
        val infos = ShortcutManagerCompat.getDynamicShortcuts(context)
        return infos.map { info ->
            val extras = info.extras
            if (extras == null) {
                L.w(
                    "Shortcuts",
                    "getDynamicShortcuts: shortcut id=${info.id} has null extras; " +
                        "capabilityParameter/synonyms/pimoteUri will round-trip as empty/null " +
                        "and may force a permanent reconcile loop.",
                )
            } else {
                if (!extras.containsKey(EXTRA_CAPABILITY_PARAMETER)) {
                    L.w(
                        "Shortcuts",
                        "getDynamicShortcuts: shortcut id=${info.id} missing extra " +
                            "'$EXTRA_CAPABILITY_PARAMETER'; coercing to empty string.",
                    )
                }
                if (!extras.containsKey(EXTRA_SYNONYMS)) {
                    L.w(
                        "Shortcuts",
                        "getDynamicShortcuts: shortcut id=${info.id} missing extra " +
                            "'$EXTRA_SYNONYMS'; coercing to empty list.",
                    )
                }
            }
            val capabilityParameter = extras?.getString(EXTRA_CAPABILITY_PARAMETER) ?: ""
            val synonyms = extras?.getStringArray(EXTRA_SYNONYMS)?.toList() ?: emptyList()
            val pimoteUri = extras?.getString(EXTRA_PIMOTE_URI)
            DesiredShortcut(
                shortcutId = info.id,
                shortLabel = info.shortLabel.toString(),
                longLabel = info.longLabel?.toString() ?: "",
                capabilityParameter = capabilityParameter,
                synonyms = synonyms,
                pimoteUri = pimoteUri,
                rank = info.rank,
                serverId = extras?.getString("serverId"),
            )
        }
    }
}
