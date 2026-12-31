package com.pimote.android.conversation

import android.content.Context
import okhttp3.OkHttpClient
import com.pimote.android.net.AndroidNetworkAvailabilityMonitor
import com.pimote.android.net.OkHttpWsTransport
import com.pimote.android.net.WsClientImpl
import com.pimote.android.settings.Settings
import com.pimote.android.shortcuts.ShortcutsRunner
import com.pimote.android.telephony.CallAccount
import com.pimote.android.telephony.PinnedController
import com.pimote.android.theme.ThemeCache
import com.pimote.android.theme.uiThemes
import java.io.Closeable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** A directory owns one reference. Telecom retains the same socket beyond the UI's lifetime. */
internal class NativeAccount(
    context: Context,
    val config: Settings.Config,
    client: OkHttpClient,
    parent: CoroutineScope,
    shortcuts: ShortcutsRunner,
    pin: (NativeAccount, Boolean) -> PinnedController?,
) : Closeable {
    private val scope = CoroutineScope(parent.coroutineContext + SupervisorJob(parent.coroutineContext[Job]))
    val ws = WsClientImpl(
        transport = OkHttpWsTransport(client),
        networkMonitor = AndroidNetworkAvailabilityMonitor(context),
        scope = scope,
    )
    val repository = ConversationRepositoryImpl(ws, scope)
    val calls = CallAccount(config.id, repository.directory) { takeover -> pin(this, takeover) }
    private var references = 1

    init {
        repository.start()
        ws.connect(config.pimoteOrigin, config.user)
        scope.launch { shortcuts.follow(config, repository) }
        scope.launch {
            val cache = ThemeCache(context)
            ws.uiThemes().collect { cache.save(config.pimoteOrigin, config.user, it) }
        }
    }

    @Synchronized
    fun retain(): Boolean {
        if (references == 0) return false
        references++
        return true
    }

    @Synchronized
    override fun close() {
        if (--references > 0) return
        ws.disconnect()
        repository.stop()
        scope.cancel()
    }
}
