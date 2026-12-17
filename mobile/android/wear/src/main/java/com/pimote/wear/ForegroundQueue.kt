package com.pimote.wear

import kotlinx.coroutines.flow.MutableStateFlow

/** Retain the visible decision across ambient mode and the system input activity.
 * An approved reply can arrive before onStart; consume it only on a fresh attachment. */
internal class ForegroundQueue {
    val state = MutableStateFlow(WatchState(Page.Loading("Pimote")))
    private var live: QueueController? = null
    private var approved: Pair<Decision, Action.Reply>? = null

    fun disconnect() {
        live = null
        if (state.value.page is Page.Queue) state.value = state.value.copy(busy = false, refreshing = true)
    }

    fun reset(screen: WatchState) {
        live = null
        approved = null
        state.value = screen
    }

    fun show(controller: QueueController, update: WatchState) {
        if (update.page !is Page.Queue) return
        live = controller
        state.value = update
        val (destination, reply) = approved ?: return
        approved = null
        act(destination, reply)
    }

    fun offline(uncertain: Boolean) {
        val queue = state.value.page as? Page.Queue
        val notice = when {
            uncertain -> "Check whether your action went through"
            approved != null -> "Offline. Your reply wasn’t sent."
            else -> "Offline"
        }
        reset(WatchState(queue ?: Page.Offline, notice = notice, offline = true, canSignOut = state.value.canSignOut))
    }

    fun act(key: Decision, action: Action) {
        val controller = live
        if (controller == null) {
            val visible = (state.value.page as? Page.Queue)?.item
            if (action is Action.Reply && !state.value.offline && visible?.key == key && visible.canReply) {
                approved = key to action
            }
            return
        }
        val item = (controller.state.value.page as? Page.Queue)?.item
        if (action is Action.Reply && (item?.key != key || !item.canReply || controller.state.value.busy)) {
            state.value = state.value.copy(notice = "Session changed. Your reply wasn’t sent.")
            return
        }
        controller.act(key, action)
    }
}
