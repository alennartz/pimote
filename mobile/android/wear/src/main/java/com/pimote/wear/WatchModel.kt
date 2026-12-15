package com.pimote.wear

import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.pimote.android.net.computeReconnectDelayMs
import kotlinx.coroutines.*

class WatchModel(application: android.app.Application) : AndroidViewModel(application), Watch {
    private val app = application as WearApp
    private val queue = ForegroundQueue()
    override val state = queue.state
    private val worker = Dispatchers.IO.limitedParallelism(1)
    private var foreground = false
    private var access: Job? = null
    private var live: Job? = null
    private var login = Page.Login(app.getString(R.string.host), "default")
    private var pass = Pass()

    fun start() {
        if (foreground) return
        foreground = true
        if (access?.isActive != true && state.value.page !is Page.Login) retry()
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
        pass = Pass()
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
        live = viewModelScope.launch {
            var attempt = 0
            var refresh = false
            while (isActive) {
                try {
                    val credentials = if (refresh) app.auth.refresh() else app.auth.credentials()
                    if (credentials == null) {
                        app.complication.clear()
                        queue.reset(WatchState(login))
                        return@launch
                    }
                    login = Page.Login(credentials.host, credentials.profile)
                    coroutineScope {
                        val scope = CoroutineScope(coroutineContext + worker)
                        val controller = startQueue(scope, app.sessionsFor(scope, credentials), pass)
                        controller.state.collect {
                            if (it.page is Page.Queue) {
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
                            queue.reset(WatchState(login, notice = "Please sign in again"))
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

    override fun revisit() { queue.revisit() }
    override fun act(key: Decision, action: Action) { queue.act(key, action) }
}
