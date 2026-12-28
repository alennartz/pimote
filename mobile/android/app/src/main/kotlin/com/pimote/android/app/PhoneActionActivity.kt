package com.pimote.android.app

import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.ProgressBar
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.MainThread
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import com.pimote.android.client.BuildConfig.HANDOFF_SCHEME
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

internal typealias PhoneAction = suspend (ComponentActivity) -> Unit

// Android may deliver the tapped intent before Chrome dispatches the message.
// No operation or server is ever inferred from an exported activity's extras.
@MainThread
internal class PhoneActions(private val scope: CoroutineScope) {
    private val pending = MutableStateFlow<Map<String, PhoneAction>>(emptyMap())

    fun offer(id: String, action: PhoneAction) {
        if (id.length != 36 || pending.value.size >= 8 || id in pending.value) return
        pending.value += id to action
        scope.launch(Dispatchers.Main.immediate) {
            delay(5_000)
            if (pending.value[id] === action) pending.value -= id
        }
    }

    suspend fun take(intent: Intent): PhoneAction? {
        val uri = intent.data ?: return null
        if (intent.action != Intent.ACTION_VIEW || uri.scheme != HANDOFF_SCHEME || uri.host != "bridge") return null
        val id = uri.pathSegments.singleOrNull()?.takeIf { it.length == 36 } ?: return null
        return withTimeoutOrNull(1_500) {
            pending.first { id in it }
            pending.value[id]?.also { pending.value -= id }
        }
    }
}

class PhoneActionActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState != null) {
            finish()
            return
        }
        lifecycleScope.launch {
            try {
                val action = pimoteContainer.phoneActions.take(intent) ?: return@launch
                lifecycle.withResumed { }
                val progress = launch {
                    delay(600)
                    val frame = FrameLayout(this@PhoneActionActivity)
                    frame.addView(ProgressBar(this@PhoneActionActivity), FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
                    setContentView(frame)
                }
                try {
                    action(this@PhoneActionActivity)
                } finally {
                    progress.cancel()
                }
            } finally {
                finish()
            }
        }
    }
}

internal suspend fun ComponentActivity.awaitPermissions(vararg permissions: String): Boolean {
    val missing = permissions.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
    if (missing.isEmpty()) return true
    val result = CompletableDeferred<Boolean>()
    val launcher = activityResultRegistry.register("phone-permissions", ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        result.complete(missing.all { grants[it] == true })
    }
    return try {
        launcher.launch(missing.toTypedArray())
        val granted = result.await()
        lifecycle.withResumed { granted }
    } finally {
        launcher.unregister()
    }
}
