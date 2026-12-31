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
                queue.reset(WatchState(Page.Loading("Checking queue")))
                if (foreground && next != null && checking?.isActive != true) connect(next)
            }
        }
    }

    fun openAlert(uri: Uri?) {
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
            if (current.selection == null || current.selection.access == "pending") app.phone.requestSelection()
            else app.phone.report(current.selection, "received")
            if (current === account && state.value.page !is Page.Unavailable) connect(current)
        }
    }

    private fun connect(current: WatchConnection) {
        live?.cancel()
        live = viewModelScope.launch {
            var attempt = 0
            var rejected: String? = null
            var ready = false
            while (isActive && current === app.selection.connection.value) {
                val link = saved.get<Any>("alert") as? String
                val alert = link?.let { ConversationAlert.parse(Uri.parse(it)) }
                if (link != null && alert == null) {
                    queue.reset(WatchState(Page.Unavailable("Unsupported alert")))
                    return@launch
                }
                val selection = current.selection
                if (selection == null || selection.access == "pending") {
                    val page = when {
                        alert != null -> Page.Unavailable("Watch not connected")
                        selection == null -> Page.Setup("Choose a server on your phone.")
                        else -> Page.Setup("Open Pimote on your phone to sign in for ${selection.host} · ${selection.profile}.")
                    }
                    queue.reset(WatchState(page))
                    return@launch
                }
                var token: String? = null
                try {
                    val credentials = app.phone.credentials(current, rejected)
                    token = credentials?.token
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
                        val conversations = app.conversationsFor(scope, current, credentials) { update ->
                            withContext(Dispatchers.Main.immediate) {
                                if (current === app.selection.connection.value && theme.value != update) {
                                    app.themes.save(selection.origin, selection.profile, update)
                                    theme.value = update
                                    app.refreshTile()
                                }
                            }
                        }
                        val controller = startQueue(scope, conversations, selected, alert)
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
                                rejected = null
                            }
                            queue.show(controller, it)
                        }
                    }
                } catch (e: Exception) {
                    ensureActive()
                    if (current !== app.selection.connection.value) return@launch
                    val uncertain = state.value.busy
                    queue.disconnect()
                    if (e is SignInRequired) {
                        if (rejected != null || token == null) {
                            requireLogin(selection, alert)
                            return@launch
                        }
                        rejected = token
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

    private fun requireLogin(selection: PhoneSelection, alert: ConversationAlert?) {
        app.complication.clear()
        if (selection.oauth) app.phone.report(selection, "sign-in")
        val page = when {
            alert != null -> Page.Unavailable("Check phone sign-in")
            !selection.oauth -> Page.Setup("Access denied. Check Pimote on your phone.")
            else -> Page.Setup("Open Pimote on your phone to check sign-in.")
        }
        queue.reset(WatchState(page))
    }

    override fun act(key: Decision, action: Action) {
        if (account === app.selection.connection.value) queue.act(key, action)
    }
}
