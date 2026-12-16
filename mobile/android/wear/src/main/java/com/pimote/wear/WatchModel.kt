package com.pimote.wear

import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import com.pimote.android.net.computeReconnectDelayMs
import kotlinx.coroutines.*

class WatchModel(application: android.app.Application, private val saved: SavedStateHandle) : AndroidViewModel(application), Watch {
    private val app = application as WearApp
    private val queue = ForegroundQueue()
    override val state = queue.state
    private val worker = Dispatchers.IO.limitedParallelism(1)
    private var foreground = false
    private var access: Job? = null
    private var live: Job? = null
    private var login = Page.Login(app.getString(R.string.host), "default")

    fun openAlert(uri: Uri?) {
        if (access?.isActive == true) return
        live?.cancel()
        saved["alert"] = uri?.toString().orEmpty()
        queue.reset(WatchState(Page.Loading("Checking alert")))
        if (foreground) retry()
    }

    fun start() {
        if (foreground) return
        foreground = true
        if (access?.isActive != true && state.value.page !is Page.Login && state.value.page !is Page.Unavailable) retry()
    }

    fun stop() {
        foreground = false
        live?.cancel()
        queue.disconnect()
    }

    override fun signIn(host: String, profile: String) {
        login = Page.Login(host, profile)
        changeAccess("Continue on phone") { app.auth.login(host, profile) }
    }

    override fun signOut() = changeAccess("Signing out") { app.auth.signOut() }

    private fun changeAccess(label: String, change: suspend () -> Unit) {
        if (access?.isActive == true) return
        live?.cancel()
        saved.remove<String>("alert")
        queue.reset(WatchState(Page.Loading(label)))
        access = viewModelScope.launch {
            try {
                change()
                app.complication.clear()
                app.refreshTile()
                if (foreground) retry()
            } catch (e: Exception) {
                ensureActive()
                state.value = WatchState(login, notice = e.message)
            }
        }
    }

    override fun retry() {
        live?.cancel()
        queue.disconnect()
        if (state.value.page is Page.Unavailable) {
            saved.remove<String>("alert")
            queue.reset(WatchState(Page.Loading("Checking queue")))
        }
        live = viewModelScope.launch {
            var attempt = 0
            var refresh = false
            while (isActive) {
                val link = saved.get<Any>("alert") as? String
                val alert = link?.let { SessionAlert.parse(Uri.parse(it)) }
                if (link != null && alert == null) {
                    queue.reset(WatchState(Page.Unavailable("Unsupported alert")))
                    return@launch
                }
                try {
                    val credentials = if (refresh) app.auth.refresh() else app.auth.credentials()
                    if (credentials == null) {
                        app.complication.clear()
                        queue.reset(WatchState(if (alert != null) Page.Unavailable("Watch not signed in") else login))
                        return@launch
                    }
                    if (alert != null && !alert.matches(credentials)) {
                        queue.reset(WatchState(Page.Unavailable("Different server or profile")))
                        return@launch
                    }
                    login = Page.Login(credentials.host, credentials.profile)
                    coroutineScope {
                        val scope = CoroutineScope(coroutineContext + worker)
                        val selected = (state.value.page as? Page.Queue)?.item?.key
                        val controller = startQueue(scope, app.sessionsFor(scope, credentials), selected, alert)
                        controller.state.collect {
                            if (it.page is Page.Unavailable) {
                                queue.reset(it)
                                this@launch.cancel()
                            }
                            if (it.page is Page.Queue) {
                                if (it.page.item?.alert == null) saved.remove<String>("alert")
                                app.complication.publish(it.page.summary)
                                attempt = 0
                                refresh = false
                            }
                            queue.show(controller, it)
                        }
                    }
                } catch (e: Exception) {
                    ensureActive()
                    val uncertain = state.value.busy
                    queue.disconnect()
                    if (e is SignInRequired) {
                        if (refresh) {
                            app.complication.clear()
                            queue.reset(if (alert != null) WatchState(Page.Unavailable("Watch sign-in expired"))
                                else WatchState(login, notice = "Please sign in again"))
                            return@launch
                        }
                        refresh = true
                        continue
                    }
                    if (uncertain || ++attempt >= 4) {
                        queue.offline(uncertain)
                        return@launch
                    }
                    delay(computeReconnectDelayMs(attempt))
                }
            }
        }
    }

    override fun act(key: Decision, action: Action) { queue.act(key, action) }
}
