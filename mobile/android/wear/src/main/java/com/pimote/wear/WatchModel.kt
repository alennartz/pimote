package com.pimote.wear

import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import com.pimote.android.net.computeReconnectDelayMs
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow

class WatchModel(application: android.app.Application, private val saved: SavedStateHandle) : AndroidViewModel(application), Watch {
    private val app = application as WearApp
    private val queue = ForegroundQueue()
    override val state = queue.state
    private val worker = Dispatchers.IO.limitedParallelism(1)
    private var foreground = false
    private var access: Job? = null
    private var live: Job? = null
    private var checking: Job? = null
    private var account = app.selection.connection.value
    val theme = MutableStateFlow(app.cachedTheme(account?.selection))

    init {
        viewModelScope.launch {
            app.selection.connection.collect { next ->
                if (account === next) return@collect
                account = next
                theme.value = app.cachedTheme(next?.selection)
                if (state.value.page is Page.Queue) saved.remove<String>("alert")
                live?.cancel()
                access?.cancel()
                queue.reset(WatchState(Page.Loading("Checking queue")))
                if (foreground && next != null && checking?.isActive != true) connect(next)
            }
        }
    }

    fun openAlert(uri: Uri?) {
        if (access?.isActive == true) return
        live?.cancel()
        saved["alert"] = uri?.toString().orEmpty()
        queue.reset(WatchState(Page.Loading("Checking alert")))
        if (foreground) checkPhone()
    }

    fun start() {
        if (foreground) return
        foreground = true
        checkPhone()
    }

    fun stop() {
        foreground = false
        checking?.cancel()
        live?.cancel()
        queue.disconnect()
    }

    override fun signIn() {
        val page = state.value.page as? Page.Login ?: return
        changeAccess("Continue on phone") { _, selection -> app.auth(selection).login(page.host, page.profile) }
    }

    override fun signOut() = changeAccess("Signing out") { current, selection ->
        app.selection.signOut(current) { app.auth(selection).signOut() }
    }

    private fun changeAccess(label: String, change: suspend (WatchConnection, PhoneSelection) -> Unit) {
        val current = account ?: return
        val selection = current.selection ?: return
        if (!selection.oauth || current !== app.selection.connection.value || access?.isActive == true) return
        live?.cancel()
        saved.remove<String>("alert")
        queue.reset(WatchState(Page.Loading(label)))
        access = viewModelScope.launch {
            try {
                change(current, selection)
                ensureActive()
                app.complication.clear()
                app.refreshTile()
                if (foreground && current === app.selection.connection.value) connect(current)
            } catch (e: Exception) {
                ensureActive()
                state.value = WatchState(Page.Login(selection.host, selection.profile), notice = e.message)
            }
        }
    }

    override fun retry() {
        if (state.value.page is Page.Unavailable) {
            saved.remove<String>("alert")
            queue.reset(WatchState(Page.Loading("Checking queue")))
        }
        checkPhone()
    }

    private fun checkPhone() {
        checking?.cancel()
        live?.cancel()
        queue.disconnect()
        checking = viewModelScope.launch {
            val current = try {
                app.selection.refresh()
            } catch (_: Exception) {
                ensureActive()
                queue.reset(WatchState(Page.Setup("Check Pimote on your phone.")))
                return@launch
            }
            ensureActive()
            if (current.selection == null) app.phone.requestSelection()
            else app.phone.report(current.selection, "received")
            if (access?.isActive != true && current === account && state.value.page !is Page.Unavailable) connect(current)
        }
    }

    private fun connect(current: WatchConnection) {
        live?.cancel()
        live = viewModelScope.launch {
            var attempt = 0
            var refresh = false
            var ready = false
            while (isActive && current === app.selection.connection.value) {
                val link = saved.get<Any>("alert") as? String
                val alert = link?.let { SessionAlert.parse(Uri.parse(it)) }
                if (link != null && alert == null) {
                    queue.reset(WatchState(Page.Unavailable("Unsupported alert")))
                    return@launch
                }
                val selection = current.selection
                if (selection == null || selection.access == "pending") {
                    val page = when {
                        alert != null -> Page.Unavailable("Watch not connected")
                        selection == null -> Page.Setup("Choose a server on your phone.")
                        else -> Page.Setup("Sign in on your phone for ${selection.host} · ${selection.profile}.")
                    }
                    queue.reset(WatchState(page))
                    return@launch
                }
                try {
                    val credentials = selection.credentials {
                        val auth = app.auth(selection)
                        if (refresh) auth.refresh() else auth.credentials()
                    }
                    ensureActive()
                    if (current !== app.selection.connection.value) return@launch
                    if (credentials == null) {
                        requireLogin(selection, alert)
                        return@launch
                    }
                    if (alert != null && !alert.matches(credentials)) {
                        queue.reset(WatchState(Page.Unavailable("Different server or profile")))
                        return@launch
                    }
                    coroutineScope {
                        val scope = CoroutineScope(coroutineContext + worker)
                        val selected = (state.value.page as? Page.Queue)?.item?.key
                        val sessions = app.sessionsFor(scope, current, credentials) { update ->
                            withContext(Dispatchers.Main.immediate) {
                                if (current === app.selection.connection.value && theme.value != update) {
                                    app.themes.save(selection.origin, selection.profile, update)
                                    theme.value = update
                                    app.refreshTile()
                                }
                            }
                        }
                        val controller = startQueue(scope, sessions, selected, alert)
                        controller.state.collect {
                            if (current !== app.selection.connection.value) return@collect
                            if (it.page is Page.Unavailable) {
                                queue.reset(it)
                                this@launch.cancel()
                            }
                            if (it.page is Page.Queue) {
                                val opened = it.page.item?.alert
                                if (!ready) {
                                    app.phone.report(selection, "ready")
                                    if (opened != null && opened == alert) app.alerts.opened(opened)
                                    ready = true
                                }
                                if (opened == null) saved.remove<String>("alert")
                                app.complication.publish(it.page.summary) { app.selection.connection.value === current }
                                attempt = 0
                                refresh = false
                            }
                            queue.show(controller, it.copy(canSignOut = selection.oauth))
                        }
                    }
                } catch (e: Exception) {
                    ensureActive()
                    if (current !== app.selection.connection.value) return@launch
                    val uncertain = state.value.busy
                    queue.disconnect()
                    if (e is SignInRequired) {
                        if (refresh || !selection.oauth) {
                            requireLogin(selection, alert)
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

    private fun requireLogin(selection: PhoneSelection, alert: SessionAlert?) {
        app.complication.clear()
        if (selection.oauth) app.phone.report(selection, "sign-in")
        val page = when {
            alert != null -> Page.Unavailable("Watch not signed in")
            !selection.oauth -> Page.Setup("Access denied. Check Pimote on your phone.")
            else -> Page.Login(selection.host, selection.profile)
        }
        queue.reset(WatchState(page))
    }

    override fun act(key: Decision, action: Action) {
        if (account === app.selection.connection.value) queue.act(key, action)
    }
}
