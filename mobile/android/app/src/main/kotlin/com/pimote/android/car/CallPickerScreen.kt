package com.pimote.android.car

import android.content.Intent
import androidx.annotation.DrawableRes
import androidx.car.app.CarContext
import androidx.car.app.CarToast
import androidx.car.app.Screen
import androidx.car.app.constraints.ConstraintManager
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.CarColor
import androidx.car.app.model.CarIcon
import androidx.car.app.model.ItemList
import androidx.car.app.model.Row
import androidx.car.app.model.SearchTemplate
import androidx.core.graphics.drawable.IconCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.pimote.android.R
import com.pimote.android.call.CallEndReason
import com.pimote.android.call.CallState
import com.pimote.android.call.ConversationTarget
import com.pimote.android.net.WsState
import com.pimote.android.conversation.emptyCallQueueMessage
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/** A single search surface keeps speech, tap and live updates on the same destination list. */
internal class CallPickerScreen(
    carContext: CarContext,
    private val calls: CarCalls,
    private val workspaces: Boolean = false,
    initialQuery: String = "",
) : Screen(carContext), SearchTemplate.SearchCallback {
    private var query = initialQuery
    private data class Interrupt(val target: CarTarget, val account: String)
    private var confirmation: Interrupt? = null
    private var pending: Job? = null
    private var admissionFailed = false
    private var stalled = false
    private var previous = calls.status.value
    private val limit get() = carContext.getCarService(ConstraintManager::class.java)
        .getContentLimit(ConstraintManager.CONTENT_LIMIT_TYPE_LIST)

    init {
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch {
                    calls.status.collect { state ->
                        if (previous.account != null && previous.account != state.account) {
                            query = ""
                            pending?.cancel()
                        }
                        if (previous.account != state.account || state.inCall || !state.ready) confirmation = null
                        if (previous.inCall && !state.inCall) query = ""
                        previous = state
                        invalidate()
                    }
                }
                watchLoading()
            }
        }
    }

    private suspend fun watchLoading() {
        calls.status.map { !it.ready || (workspaces && !it.directory.workspacesLoaded) }
            .distinctUntilChanged()
            .collectLatest { waiting ->
                stalled = false
                if (waiting) {
                    delay(12_000)
                    stalled = true
                    invalidate()
                }
            }
    }

    fun showSearch(intent: Intent) {
        query = intent.searchQuery()
        confirmation = null
        admissionFailed = false
        invalidate()
    }

    override fun onSearchTextChanged(searchText: String) {
        query = searchText
        admissionFailed = false
        invalidate()
    }

    override fun onSearchSubmitted(searchText: String) {
        query = searchText
        admissionFailed = false
        invalidate()
        val state = calls.status.value
        if (!state.voiceReady || state.inCall || pending?.isActive == true) return
        val requested = confirmation
        if (requested != null && searchText.trim().equals("interrupt", ignoreCase = true)) {
            dial(requested.target, requested.account, confirmed = true)
            return
        }
        confirmation = null
        val result = state.choices()
        when {
            result.direct != null -> dial(result.direct, state.account)
            result.rows.isNotEmpty() -> toast("Choose a match or say the full name")
        }
    }

    private fun CarStatus.choices() = if (!workspaces && query.isBlank()) {
        val rows = if (ready) queue else emptyList()
        CarChoices((listOf(workQueue) + rows).take(limit.coerceAtLeast(0)), null, directory.emptyCallQueueMessage())
    } else contacts.choices(query, workspaces, limit)

    private fun dial(request: CarTarget, account: String?, confirmed: Boolean = false) {
        val state = calls.status.value
        if (pending != null || state.inCall || state.otherServerBusy ||
            (confirmed && (request != confirmation?.target || account != confirmation?.account))) return
        val ready = if (request == workQueue) state.voiceReady else state.ready
        if (!ready || account == null || state.account != account || calls.missingPermission() != null) {
            invalidate()
            return
        }
        // Host callbacks can outlive the list they came from. Never redirect a stale tap.
        val target = if (request.queued) state.queue.find { it.uri == request.uri }
            else state.contacts.find(request.uri)
        if (target == null || target.loading) {
            confirmation = null
            toast(if (target == null) "No longer available" else "Still checking this conversation")
            invalidate()
            return
        }
        if (target.busy && !confirmed) {
            confirmation = Interrupt(target, account)
            query = ""
            invalidate()
            return
        }
        confirmation = null
        query = ""
        admissionFailed = false
        val dispatch = lifecycleScope.launch(start = CoroutineStart.LAZY) {
            try {
                admissionFailed = !calls.dial(account, target, confirmed)
                if (admissionFailed) toast("Couldn’t start the call")
                else if (workspaces) finish()
            } finally {
                pending = null
                invalidate()
            }
        }
        pending = dispatch
        dispatch.start()
        invalidate()
    }

    override fun onGetTemplate(): SearchTemplate {
        val state = calls.status.value
        val book = state.directory
        val permission = calls.missingPermission()
        // The host may submit speech after the phone has switched profiles.
        val template = SearchTemplate.Builder(object : SearchTemplate.SearchCallback {
            override fun onSearchTextChanged(searchText: String) {
                if (state.account == calls.status.value.account) this@CallPickerScreen.onSearchTextChanged(searchText)
            }

            override fun onSearchSubmitted(searchText: String) {
                if (state.account == calls.status.value.account) this@CallPickerScreen.onSearchSubmitted(searchText)
            }
        })
            .setHeaderAction(if (workspaces) Action.BACK else Action.APP_ICON)
            .setShowKeyboardByDefault(false)
            .setInitialSearchText(query)
        val items = ItemList.Builder()
        fun hint(text: String) { template.setSearchHint(text) }
        fun action(title: String, run: () -> Unit) {
            template.setActionStrip(ActionStrip.Builder().addAction(
                Action.Builder().setTitle(title).setOnClickListener { run() }.build(),
            ).build())
        }
        fun notice(title: String, detail: String, retry: Boolean = false) {
            hint("Pimote")
            items.addItem(row(title, detail, R.drawable.ic_error_outline, CarColor.YELLOW).build())
            if (retry) action("Retry") { if (state.account == calls.status.value.account) calls.retry() }
        }
        val busy = confirmation?.takeIf { it.account == state.account }?.target
        val home = !workspaces && query.isBlank() && busy == null
        when {
            state.otherServerBusy -> notice("Already on a call", "Use the phone to manage it.")
            state.inCall -> {
                hint("Pimote voice")
                val active = state.call is CallState.Active
                val status = when {
                    !active -> "Connecting…"
                    state.held -> "On hold"
                    state.systemMuted -> "Microphone muted by the car"
                    state.muted -> "Microphone muted"
                    book.openConversations.any { it.conversationId == state.call.conversationId && it.liveStatus == "working" } -> "Working · Talk to interrupt"
                    else -> "Say “Pimote, hang up” to end"
                }
                val name = if (active) {
                    val conversation = book.openConversations.find { it.conversationId == state.call.conversationId }
                    conversation?.name?.ifBlank { null } ?: conversation?.workspaceName ?: state.callName ?: "Pimote"
                } else state.callName ?: "Pimote"
                val info = row(name, status, R.drawable.ic_car_voice, CarColor.PRIMARY)
                items.addItem(info.build())
                if (active && !state.systemMuted && !state.held && limit > 1) {
                    val mic = if (state.muted) R.drawable.ic_mic_outlined else R.drawable.ic_mic_off
                    items.addItem(row(if (state.muted) "Unmute" else "Mute", "Microphone", mic)
                        .setOnClickListener { calls.mute(state, !state.muted) }.build())
                }
                action(if (active) "End call" else "Cancel") { calls.end(state) }
            }
            pending?.isActive == true -> {
                hint("Starting voice call…")
                action("Cancel") { pending?.cancel(); invalidate() }
                return template.setLoading(true).build()
            }
            state.loaded && state.account == null -> notice("Choose a server", "While parked, open Pimote on your phone.")
            state.signInRequired -> notice("Sign in to Pimote", "While parked, sign in on your phone.")
            permission != null && state.loaded -> notice("Allow $permission", "While parked, grant access in Pimote on your phone.")
            state.connection is WsState.Failed -> notice("Can’t reach Pimote", "Reconnecting automatically", retry = true)
            state.connection == WsState.Connected && book.voiceSupported == false -> notice("Voice is off", "Enable voice mode on your Pimote server.")
            state.ready && workspaces && !book.canStartNewCall -> notice("New calls unavailable", "Go back to resume a voice conversation.")
            workspaces && book.workspaceLoadFailed -> notice("Workspaces unavailable", "Check the server connection and try again.", retry = true)
            !state.voiceReady || (!home && !book.profileLoaded) || (workspaces && !book.workspacesLoaded) -> {
                if (stalled) notice("Still connecting", "Check your connection or try again.", retry = true)
                else {
                    hint(if (state.connection == WsState.Connected) "Loading destinations…" else "Connecting to Pimote…")
                    return template.setLoading(true).build()
                }
            }
            busy != null -> {
                hint("Say “interrupt” to confirm")
                items.addItem(row("Interrupt ${busy.title}?", "Calling will stop the current task", R.drawable.ic_call_outlined, CarColor.YELLOW)
                    .setOnClickListener { dial(busy, state.account, confirmed = true) }.build())
                action("Cancel") { confirmation = null; query = ""; invalidate() }
            }
            else -> {
                val result = state.choices()
                val failure = if (admissionFailed) "Call failed · Try again" else (state.call as? CallState.Ended)?.reason?.message()
                val retry = home && (state.rotationFailed || (!book.profileLoaded && stalled))
                hint(failure ?: when {
                    retry -> "Work queue unavailable · Search by name"
                    home && (!book.profileLoaded || state.rotation == null) -> "Loading work queue…"
                    home && state.queue.isEmpty() -> result.empty
                    workspaces -> "Say “new in” and a workspace"
                    else -> "Work queue · Search by name"
                })
                if (retry) action("Retry") { if (state.account == calls.status.value.account) calls.retry() }
                else if (!workspaces && book.canStartNewCall) action("New conversation") { screenManager.push(CallPickerScreen(carContext, calls, workspaces = true)) }
                items.setNoItemsMessage(result.empty)
                for (target in result.rows) {
                    val (image, tint) = when (target.destination) {
                        Destination.WORK_QUEUE -> R.drawable.ic_call_outlined to CarColor.PRIMARY
                        Destination.CURRENT -> R.drawable.ic_car_voice to CarColor.PRIMARY
                        Destination.CONVERSATION -> R.drawable.ic_chat_bubble_outlined to CarColor.DEFAULT
                        Destination.MANAGER -> R.drawable.ic_dashboard_outlined to CarColor.SECONDARY
                        Destination.WORKSPACE -> R.drawable.ic_car_new to CarColor.PRIMARY
                    }
                    val title = if (target == workQueue) ConversationTarget.WorkQueue.ACTION else target.title
                    items.addItem(row(title, target.detail, image, tint)
                        .setOnClickListener { dial(target, state.account) }.build())
                }
            }
        }
        return template.setItemList(items.build()).build()
    }

    private fun row(title: String, detail: String, @DrawableRes image: Int, tint: CarColor = CarColor.DEFAULT): Row.Builder {
        val icon = CarIcon.Builder(IconCompat.createWithResource(carContext, image)).setTint(tint).build()
        return Row.Builder().setTitle(title).addText(detail).setImage(icon, Row.IMAGE_TYPE_ICON)
    }

    private fun toast(text: String) = CarToast.makeText(carContext, text, CarToast.LENGTH_SHORT).show()
}

private fun CallEndReason.message() = when (this) {
    CallEndReason.CONVERSATION_GONE -> "Conversation no longer available"
    CallEndReason.IN_USE -> "In a call on another device"
    CallEndReason.DISPLACED -> "Call moved to another device"
    CallEndReason.PEER_FAILED -> "Voice disconnected · Try again"
    CallEndReason.BIND_FAILED -> "Couldn’t start voice mode"
    else -> null
}
