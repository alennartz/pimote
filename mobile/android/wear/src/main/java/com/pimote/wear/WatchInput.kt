package com.pimote.wear

import android.app.Activity
import android.app.RemoteInput
import android.content.ActivityNotFoundException
import android.view.inputmethod.EditorInfo
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult
import androidx.compose.runtime.Composable
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.ui.platform.LocalContext
import androidx.wear.input.RemoteInputIntentHelper
import androidx.wear.input.wearableExtender

internal val DecisionSaver = listSaver<Decision?, String?>(
    save = { key -> if (key == null) emptyList() else listOf(key.sessionId, key.revision, key.requestId) },
    restore = { (session, revision, request) -> Decision(requireNotNull(session), requireNotNull(revision), request) },
)

@Composable
internal fun rememberInput(label: String, confirm: String = "Done", onResult: (String) -> Unit): () -> Unit {
    val context = LocalContext.current
    val launcher = rememberLauncherForActivityResult(StartActivityForResult()) { result ->
        val data = result.data ?: return@rememberLauncherForActivityResult
        if (result.resultCode == Activity.RESULT_OK) {
            RemoteInput.getResultsFromIntent(data)?.getCharSequence("text")
                ?.toString()?.trim()?.takeIf { it.isNotEmpty() }?.let(onResult)
        }
    }
    return {
        val input = RemoteInput.Builder("text").setLabel(label).wearableExtender {
            setEmojisAllowed(false)
            setInputActionType(EditorInfo.IME_ACTION_DONE)
        }.build()
        val intent = RemoteInputIntentHelper.createActionRemoteInputIntent()
        RemoteInputIntentHelper.putRemoteInputsExtra(intent, listOf(input))
        RemoteInputIntentHelper.putTitleExtra(intent, label)
        RemoteInputIntentHelper.putConfirmLabelExtra(intent, confirm)
        RemoteInputIntentHelper.putInProgressLabelExtra(intent, "Returning…")
        try {
            launcher.launch(intent)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(context, "Text input unavailable", Toast.LENGTH_SHORT).show()
        }
    }
}
