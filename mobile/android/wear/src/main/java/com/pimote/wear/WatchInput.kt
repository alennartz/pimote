package com.pimote.wear

import android.app.Activity
import android.app.RemoteInput
import android.content.ActivityNotFoundException
import android.view.inputmethod.EditorInfo
import android.content.Intent
import android.speech.RecognizerIntent
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult
import androidx.compose.runtime.Composable
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.ui.platform.LocalContext
import androidx.wear.input.RemoteInputIntentHelper
import androidx.wear.input.wearableExtender

internal val DecisionSaver = listSaver<Decision?, String?>(
    save = { key -> if (key == null) emptyList() else listOf(key.conversationId, key.revision, key.requestId, key.connectionId) },
    restore = { (conversation, revision, request, connection) -> Decision(requireNotNull(conversation), requireNotNull(revision), request, connection) },
)

@Composable
internal fun rememberDictation(fallback: () -> Unit, onResult: (String) -> Unit): () -> Unit {
    val launcher = rememberLauncherForActivityResult(StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()
                ?.trim()?.takeIf { it.isNotEmpty() }?.let(onResult)
        }
    }
    return {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PROMPT, "Speak your reply to send")
            .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        try {
            launcher.launch(intent)
        } catch (_: ActivityNotFoundException) {
            fallback()
        }
    }
}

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
            setInputActionType(if (confirm == "Send") EditorInfo.IME_ACTION_SEND else EditorInfo.IME_ACTION_DONE)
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
