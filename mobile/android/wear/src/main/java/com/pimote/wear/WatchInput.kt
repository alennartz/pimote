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

internal data class ReplyDraft(val destination: Decision, val text: String? = null) {
    companion object {
        val Saver = listSaver<ReplyDraft?, String?>(
            save = { draft ->
                if (draft == null) emptyList() else with(draft.destination) {
                    listOf(sessionId, revision, requestId, draft.text)
                }
            },
            restore = { (session, revision, request, text) ->
                ReplyDraft(Decision(requireNotNull(session), requireNotNull(revision), request), text)
            },
        )
    }
}

@Composable
internal fun rememberInput(label: String, onResult: (String) -> Unit): () -> Unit {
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
        RemoteInputIntentHelper.putConfirmLabelExtra(intent, "Done")
        RemoteInputIntentHelper.putInProgressLabelExtra(intent, "Returning…")
        try {
            launcher.launch(intent)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(context, "Text input unavailable", Toast.LENGTH_SHORT).show()
        }
    }
}
