package com.pimote.wear

import androidx.activity.compose.BackHandler
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.material3.AppScaffold
import androidx.wear.compose.material3.MaterialTheme

@Composable
fun WatchScreen(watch: Watch) {
    val state by watch.state.collectAsStateWithLifecycle()
    var destination by rememberSaveable(stateSaver = DecisionSaver) { mutableStateOf(null) }
    val input = rememberInput("Reply", confirm = "Send") { answer ->
        val key = destination
        destination = null
        if (key != null) watch.act(key, Action.Reply(answer))
    }
    var signingOut by remember { mutableStateOf(false) }

    MaterialTheme(colorScheme = WatchColors) {
        AppScaffold {
            CompositionLocalProvider(LocalBusy provides (state.busy || state.refreshing)) {
                val page = state.page
                when {
                    page is Page.Loading -> WatchList(state.notice) {
                        heading(page.label)
                    }
                    page is Page.Login -> {
                        LaunchedEffect(Unit) {
                            destination = null
                            signingOut = false
                        }
                        Login(page, state.notice, watch::signIn)
                    }
                    signingOut -> {
                        Confirm("Sign out?", "Sign out", cancel = { signingOut = false }) {
                            destination = null
                            signingOut = false
                            watch.signOut()
                        }
                    }
                    page is Page.Queue -> {
                        Queue(
                            watch, page, state.notice, state.offline,
                            reply = { key ->
                                destination = key
                                input()
                            },
                            signOut = { signingOut = true },
                        )
                    }
                    else -> {
                        WatchList(state.notice) {
                            heading("Can’t connect", "Pimote")
                            command("Retry", Tone.Primary, run = watch::retry)
                            command("Sign out", Tone.Quiet) { signingOut = true }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Login(page: Page.Login, notice: String?, signIn: (String, String) -> Unit) {
    var host by rememberSaveable(page.host) { mutableStateOf(page.host) }
    var profile by rememberSaveable(page.profile) { mutableStateOf(page.profile) }
    val editHost = rememberInput("Server hostname") { host = it }
    val editProfile = rememberInput("Pimote profile") { profile = it }
    WatchList(notice) {
        heading("Pimote")
        command("Server", detail = host.ifBlank { "Enter hostname" }, run = editHost)
        command("Profile", detail = profile, run = editProfile)
        command("Sign in on phone", Tone.Primary, enabled = host.isNotBlank() && profile.isNotBlank()) {
            signIn(host, profile)
        }
    }
}

@Composable
private fun Queue(
    watch: Watch,
    page: Page.Queue,
    notice: String?,
    offline: Boolean,
    reply: (Decision) -> Unit,
    signOut: () -> Unit,
) {
    val current = page.item
    if (offline) {
        WatchList(notice) {
            command("Retry", Tone.Primary, run = watch::retry)
            if (current != null) {
                heading(current.title ?: current.workspace)
                message(current.text)
            }
            command("Sign out", Tone.Quiet, run = signOut)
        }
        return
    }
    if (current == null) {
        WatchList(notice) {
            if (page.skipped > 0) {
                heading("${page.skipped} skipped", "This pass")
                command("Revisit", Tone.Primary, run = watch::revisit)
            } else if (page.answered > 0) {
                heading("Waiting for others", "Answered")
            } else {
                heading("All caught up", "Pimote")
                counts(page.summary, done = false)
            }
            command("Refresh", run = watch::retry)
            command("Sign out", Tone.Quiet, run = signOut)
        }
        return
    }
    key(current.key) {
        var archiving by remember { mutableStateOf(false) }
        var reading by remember { mutableStateOf(false) }
        val act: (Action) -> Unit = { watch.act(current.key, it) }
        when {
            archiving && current.canArchive -> Confirm(
                "Archive session?", "Archive", current.title ?: current.workspace, cancel = { archiving = false },
            ) {
                archiving = false
                act(Action.Archive)
            }
            reading && current.previous != null -> {
                BackHandler { reading = false }
                WatchList {
                    heading("Your last message", current.workspace)
                    message(current.previous.ifBlank { "No previous message." })
                    command("Back") { reading = false }
                }
            }
            else -> key(current.deferred) {
                WatchList(notice) {
                    counts(page.summary, current.done)
                    session(current, act, reply)
                    if (current.canArchive) command("Archive session") { archiving = true }
                    command("Skip") { act(Action.Skip) }
                    if (current.key.requestId == null && (current.canReply || current.canArchive)) command("Your last message") {
                        reading = true
                        if (current.previous == null) act(Action.Previous)
                    }
                    if (page.skipped > 0) command("Revisit skipped", run = watch::revisit)
                    command("Sign out", Tone.Quiet, run = signOut)
                }
            }
        }
    }
}

private fun TransformingLazyColumnScope.session(item: Item, act: (Action) -> Unit, reply: (Decision) -> Unit) {
    heading(item.title ?: item.key.sessionId.take(8), item.workspace)
    message(item.text)
    if (item.deferred) command("Read more") { act(Action.Expand) }
    item.options.forEachIndexed { index, option ->
        val label = if (option.length > 140) {
            message("${index + 1}. $option")
            "Choose ${index + 1}"
        } else option
        command(label, Tone.Choice) { act(Action.Choose(index)) }
    }
    if (item.canReply) {
        val custom = item.options.isNotEmpty()
        command(if (custom) "Custom answer" else "Reply", if (custom) Tone.Secondary else Tone.Primary) {
            reply(item.key)
        }
    }
}

@Composable
private fun Confirm(title: String, label: String, context: String? = null, cancel: () -> Unit, confirm: () -> Unit) {
    BackHandler(onBack = cancel)
    WatchList {
        heading(title, context)
        command(label, Tone.Primary, run = confirm)
        command("Cancel", run = cancel)
    }
}
