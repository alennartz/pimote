package com.pimote.android.ui.theme

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.pimote.android.app.AppContainer
import com.pimote.android.net.AndroidNetworkAvailabilityMonitor
import com.pimote.android.net.OkHttpWsTransport
import com.pimote.android.net.WsClientImpl
import com.pimote.android.theme.ThemeCache
import com.pimote.android.theme.fallback
import com.pimote.android.theme.uiThemes
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
internal fun PhoneTheme(
    app: AppContainer,
    directoryOpen: Boolean,
    callServerId: String? = null,
    content: @Composable () -> Unit,
) {
    val context = LocalContext.current.applicationContext
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val cache = remember(context) { ThemeCache(context) }
    val config = if (callServerId == null) {
        app.settings.current.collectAsState().value
    } else {
        app.settings.servers.collectAsState().value.find { it.id == callServerId }
    }
    val saved = config?.let {
        val origin = it.pimoteOrigin
        val user = it.user
        key(origin, user) {
            val initial = remember { cache.read(origin, user) }
            remember { cache.observe(origin, user) }.collectAsState(initial).value
        }
    }

    // Calls and Drive already refresh the palette on their NativeAccount socket.
    if (!directoryOpen && config != null && config.pimoteOrigin.startsWith("https://")) {
        val grants by app.access.signedIn.collectAsState()
        if (config.hasRequiredGrant(grants)) {
            LaunchedEffect(lifecycle, config) {
                lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                    withContext(Dispatchers.IO) {
                        val socket = WsClientImpl(
                            OkHttpWsTransport(app.access.client(config)),
                            AndroidNetworkAvailabilityMonitor(context), this,
                        )
                        try {
                            socket.connect(config.pimoteOrigin, config.user)
                            socket.uiThemes().collect { cache.save(config.pimoteOrigin, config.user, it) }
                        } finally {
                            socket.disconnect()
                        }
                    }
                }
            }
        }
    }

    val theme = saved ?: fallback(isSystemInDarkTheme())
    val window = LocalActivity.current?.window
    if (window != null) SideEffect {
        val bars = WindowCompat.getInsetsController(window, window.decorView)
        bars.isAppearanceLightStatusBars = !theme.dark
        bars.isAppearanceLightNavigationBars = !theme.dark
    }
    PimoteTheme(theme, content)
}
