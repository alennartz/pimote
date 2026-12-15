package com.pimote.wear

import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.pimote.android.net.computeReconnectDelayMs
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow

class WatchModel(application: android.app.Application) : AndroidViewModel(application), Watch {
    private val app = application as WearApp
    override val state = MutableStateFlow(WatchState(Page.Loading("Connecting")))
    private val worker = Dispatchers.IO.limitedParallelism(1)
    private var foreground = false
    private var access: Job? = null
    private var live: Job? = null
    private var login = Page.Login(app.getString(R.string.host), "default")
    private var pass = Pass()
    private var queue: QueueController? = null

    fun start() {
        if (foreground) return
        foreground = true
        if (access?.isActive != true && state.value.page !is Page.Login) retry()
    }

    fun stop() {
        foreground = false
        live?.cancel()
        queue = null
    }

    override fun signIn(host: String, profile: String) {
        login = Page.Login(host, profile)
        changeAccess("Continue on phone") { app.auth.login(host, profile) }
    }

    override fun signOut() = changeAccess("Signing out") { app.auth.signOut() }

    private fun changeAccess(label: String, change: suspend () -> Unit) {
        if (access?.isActive == true) return
        live?.cancel()
        queue = null
        pass = Pass()
        state.value = WatchState(Page.Loading(label))
        access = viewModelScope.launch {
            try {
                change()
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
        queue = null
        state.value = WatchState(Page.Loading("Connecting"))
        live = viewModelScope.launch {
            var attempt = 0
            var refresh = false
            while (isActive) {
                try {
                    val credentials = if (refresh) app.auth.refresh() else app.auth.credentials()
                    if (credentials == null) {
                        state.value = WatchState(login)
                        return@launch
                    }
                    login = Page.Login(credentials.host, credentials.profile)
                    coroutineScope {
                        val scope = CoroutineScope(coroutineContext + worker)
                        val controller = startQueue(scope, app.sessionsFor(scope, credentials), pass)
                        queue = controller
                        controller.state.collect {
                            if (it.page is Page.Queue) {
                                attempt = 0
                                refresh = false
                            }
                            state.value = it
                        }
                    }
                } catch (e: Exception) {
                    ensureActive()
                    queue = null
                    if (e is SignInRequired) {
                        if (refresh) {
                            state.value = WatchState(login, notice = "Please sign in again")
                            return@launch
                        }
                        refresh = true
                        continue
                    }
                    val uncertain = state.value.busy
                    state.value = WatchState(Page.Offline, notice = if (uncertain) "Check whether your action went through" else null)
                    if (uncertain || ++attempt >= 4) return@launch
                    delay(computeReconnectDelayMs(attempt))
                }
            }
        }
    }

    override fun revisit() { queue?.revisit() }
    override fun act(key: Decision, action: Action) { queue?.act(key, action) }
}
